"""Run the extension and server suites in isolation. An optional QA Python can host Playwright."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    node = os.environ.get("NODE", "node")
    browser = os.environ.get("BROWSER_PYTHON", sys.executable)
    javascript = sorted(path.relative_to(ROOT) for path in (ROOT / "tests").glob("*.test.cjs"))
    browser_tests = ["tests/test_popup.py", "tests/test_playback.py", "tests/test_bfcache.py",
                     "tests/test_sync_browser.py"]
    other_tests = sorted(path.relative_to(ROOT).as_posix() for path in (ROOT / "tests").glob("test_*.py")
                         if path.relative_to(ROOT).as_posix() not in browser_tests)
    commands = [
        [node, "--test", *javascript],
        [sys.executable, "-m", "pytest", "-q", "-rs", *other_tests],
        [browser, "-m", "pytest", "-q", "-rs", *browser_tests],
    ]
    with tempfile.TemporaryDirectory(prefix="bili-check-") as folder:
        env = dict(os.environ, SERVER_PYTHON=sys.executable, LIBRARY_DB=str(Path(folder) / "qa.sqlite3"),
                   UPDATES_DIR=str(Path(folder) / "releases"))
        for cmd in commands:
            print("+", *cmd, flush=True)
            subprocess.run(cmd, cwd=ROOT, env=env, check=True)


if __name__ == "__main__":
    main()
