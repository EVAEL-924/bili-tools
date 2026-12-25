"""Build an immutable ZIP; --publish atomically publishes RSA-signed update metadata."""
import argparse
import base64
import hashlib
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from urllib.parse import urlsplit
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def signing_text(data):
    return (f"bili-tools-update-v1\n{data['version']}\n{data['url']}\n"
            f"{data['size']}\n{data['sha256']}\n").encode("utf-8")


def public_xml(key):
    # Release keys use OpenSSL's standard RSA exponent 65537.
    modulus = subprocess.check_output(["openssl", "rsa", "-in", str(key), "-noout", "-modulus"], stderr=subprocess.DEVNULL)
    raw = bytes.fromhex(modulus.decode().strip().split("=", 1)[1])
    return f"<RSAKeyValue><Modulus>{base64.b64encode(raw).decode()}</Modulus><Exponent>AQAB</Exponent></RSAKeyValue>"


class PopupAssets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.files = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag in ("script", "img") and values.get("src"):
            self.files.append(values["src"])
        if tag == "link" and values.get("rel") == "stylesheet":
            self.files.append(values["href"])


def validate_assets(extension: Path, manifest: dict) -> set[str]:
    """Check manifest, HTML and static JS dependencies before writing a release."""
    worker = manifest["background"]["service_worker"]
    popup = manifest["action"]["default_popup"]
    required = [worker, popup, "icons/lucide.svg", "icons/lucide/LICENSE", "icons/SOURCE.txt", "icons/bilibili.svg"]
    required.extend(manifest["icons"].values())
    required.extend(manifest["action"]["default_icon"].values())
    for content in manifest["content_scripts"]:
        required.extend(content.get("js", []))
    seen = set()
    while required:
        name = required.pop()
        if name in seen:
            continue
        seen.add(name)
        path = extension / name
        if Path(name).is_absolute() or any(part.startswith(".") for part in Path(name).parts) or not path.is_file():
            raise ValueError(f"Missing extension asset: {name}")
        if name == popup:
            parser = PopupAssets()
            parser.feed(path.read_text(encoding="utf-8"))
            required.extend(parser.files)
        elif path.suffix == ".js":
            source = path.read_text(encoding="utf-8")
            if name == worker:
                for arguments in re.findall(r"importScripts\(([^)]*)\)", source):
                    required.extend(re.findall(r"""["']([^"']+)["']""", arguments))
            # The popup uses static relative ES module imports.
            imports = re.findall(r"""^import\s+(?:[^;]*?\s+from\s+)?["'](\./[^"']+)["']""", source, re.M)
            required.extend((Path(name).parent / dep).as_posix() for dep in imports)
    return seen


def build(extension: Path, output_dir: Path):
    manifest = json.loads((extension / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    if not re.fullmatch(r"\d+(?:\.\d+){1,3}", version) or any(int(p) > 65535 for p in version.split(".")):
        raise ValueError("Invalid Chrome version")
    validate_assets(extension, manifest)
    if (extension / "update.ps1").exists() or (extension / "更新扩展.bat").exists():
        if not (extension / "更新扩展.bat").is_file() or not (extension / "update.ps1").read_bytes().startswith(b"\xef\xbb\xbf"):
            raise ValueError("Windows builds require a launcher and UTF-8 BOM updater")
    output_dir.mkdir(parents=True, exist_ok=True)
    output = output_dir / f"bili-tools-{version}.zip"
    fd, name = tempfile.mkstemp(prefix=".package-", dir=output_dir)
    os.close(fd)
    temporary = Path(name)
    try:
        with zipfile.ZipFile(temporary, "w", zipfile.ZIP_DEFLATED) as archive:
            for path in sorted(extension.rglob("*")):
                relative = path.relative_to(extension)
                if path.is_symlink():
                    raise ValueError(f"Symlinks cannot be packaged: {relative}")
                if path.is_file() and not any(part.startswith(".") for part in relative.parts):
                    if path.suffix.lower() in {".key", ".pem", ".sqlite", ".sqlite3", ".db", ".pfx"}:
                        raise ValueError(f"Refusing to package a key or database file: {relative}")
                    info = zipfile.ZipInfo(relative.as_posix(), date_time=(2020, 1, 1, 0, 0, 0))
                    info.external_attr = 0o100644 << 16
                    info.compress_type = zipfile.ZIP_DEFLATED
                    archive.writestr(info, path.read_bytes())
        if output.exists() and output.read_bytes() != temporary.read_bytes():
            raise ValueError(f"{output.name} already exists with different contents; bump the version first")
        os.replace(temporary, output)
        return output, version
    finally:
        temporary.unlink(missing_ok=True)


def publish(package: Path, version: str, key: Path, public_base: str):
    if not key.is_file():
        raise ValueError(f"Signing key missing: {key}")
    with zipfile.ZipFile(package) as archive:
        updater = archive.read("update.ps1").decode("utf-8-sig")
        if f"$PublicKey = '{public_xml(key)}'" not in updater:
            raise ValueError("Signing key does not match the updater's pinned public key")
        if f"$UpdateUrl = '{public_base.rstrip('/')}/updates/latest.json'" not in updater:
            raise ValueError("Public URL does not match the updater")
    data = {"version": version, "url": f"{public_base.rstrip('/')}/updates/packages/{package.name}",
            "size": package.stat().st_size, "sha256": hashlib.sha256(package.read_bytes()).hexdigest()}
    signature = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", str(key)], input=signing_text(data))
    data["signature"] = base64.b64encode(signature).decode()
    fd, name = tempfile.mkstemp(prefix=".latest-", dir=package.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, package.parent / "latest.json")
    finally:
        Path(name).unlink(missing_ok=True)
    return data


def stage(extension: Path, destination: Path, channel=None, key=None):
    """Copy the approved app files only. A custom distribution is opt-in."""
    manifest = json.loads((extension / "manifest.json").read_text(encoding="utf-8"))
    expected = validate_assets(extension, manifest) | {"manifest.json"}
    files = set()
    for path in extension.rglob("*"):
        relative = path.relative_to(extension)
        if path.is_symlink():
            raise ValueError(f"Symlinks cannot be packaged: {relative}")
        if path.is_file() and not any(part.startswith(".") for part in relative.parts):
            files.add(relative.as_posix())
    if files != expected:
        raise ValueError(f"Unexpected extension files: {sorted(files ^ expected)}")
    if (extension / "config.js").read_text(encoding="utf-8").strip() != 'var BILIBILI_SYNC_CONFIG = { serverUrl: "" };':
        raise ValueError("Source must default to local-only mode. Use --channel for custom builds.")

    destination.mkdir()
    for name in files:
        target = destination / name
        target.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(extension / name, target)
    shutil.copyfile(ROOT / "LICENSE", destination / "LICENSE")
    if channel is None:
        return

    base = channel["update_base"]
    server = channel.get("server_url", "")
    revision = channel["revision"]
    if not re.fullmatch(r"https?://[a-zA-Z0-9.\-\[\]:]+", base) or not urlsplit(base).hostname:
        raise ValueError("update_base must be an HTTP(S) origin without a trailing slash")
    if server and (not re.fullmatch(r"wss?://[^\s\\@?#]+", server) or not urlsplit(server).hostname):
        raise ValueError("server_url must be an empty string or a WebSocket address")
    if type(revision) is not int or not 1 <= revision <= 65535 or manifest["version"].count(".") != 2:
        raise ValueError("Custom builds need a three-part source version and revision 1-65535")
    manifest["version"] += f".{revision}"
    (destination / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    config = {"serverUrl": server, "scriptUpdates": True}
    (destination / "config.js").write_text(
        f"var BILIBILI_SYNC_CONFIG = {json.dumps(config)};\n", encoding="utf-8", newline="\n")
    template = ROOT / "scripts" / "updater"
    shutil.copyfile(template / "更新扩展.bat", destination / "更新扩展.bat")
    script = (template / "update.ps1").read_text(encoding="utf-8-sig")
    script = script.replace("$UpdateUrl = ''", f"$UpdateUrl = '{base}/updates/latest.json'")
    script = script.replace("$PublicKey = ''", f"$PublicKey = '{public_xml(key)}'")
    (destination / "update.ps1").write_text(script, encoding="utf-8-sig", newline="\r\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", type=Path, help="External JSON profile for a signed update channel")
    parser.add_argument("--key", type=Path, default=os.environ.get("UPDATE_SIGNING_KEY"))
    parser.add_argument("--output", type=Path, help="Custom channels require a separate output directory")
    parser.add_argument("--publish", action="store_true", help="Also publish signed metadata for this channel")
    args = parser.parse_args()
    channel = None
    if args.channel:
        if not args.key or not args.output:
            parser.error("--channel requires --key and --output")
        if args.output.resolve() == (ROOT / "dist").resolve():
            parser.error("Reserve dist/ for the public package")
        channel = json.loads(args.channel.read_text(encoding="utf-8"))
    elif args.publish:
        parser.error("--publish requires --channel")
    with tempfile.TemporaryDirectory() as temp:
        source = Path(temp) / "extension"
        stage(ROOT / "extension", source, channel, args.key)
        package, version = build(source, args.output or ROOT / "dist")
    if args.publish:
        publish(package, version, args.key, channel["update_base"])
    print(package)
    print("SHA256", hashlib.sha256(package.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()
