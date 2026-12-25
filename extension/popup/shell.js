import { $, icon, text } from "./media.js";

const content = $("#content");
const pages = $("#pages");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
let toastTimer, toastAnimation;
export const tabOrder = ["tools", "library", "sync"];
const names = ["Alex", "Emma", "Oliver", "Chloe", "Lucas", "Sophie", "Henry", "Grace", "Leo", "Lily",
  "Oscar", "Alice", "Noah", "Ella", "James", "Mia", "Jack", "Ruby", "Ethan", "Lucy"];

export function randomName(exclude) {
  const choices = names.filter(name => name !== exclude);
  return choices[Math.floor(Math.random() * choices.length)];
}

export function showToast(message) {
  clearTimeout(toastTimer);
  const node = $("#toast");
  const opacity = node.hidden ? 0 : getComputedStyle(node).opacity;
  toastAnimation?.cancel();
  node.textContent = message;
  node.title = message;
  node.hidden = false;
  content.classList.add("has-toast");
  toastAnimation = reducedMotion.matches
    ? null
    : node.animate(
        [{ opacity, transform: "translateY(3px)" }, { opacity: 1, transform: "translateY(0)" }],
        { duration: 160, easing: "ease-out" },
      );
  toastTimer = setTimeout(() => dismissToast(), 2800);
}
export function dismissToast(immediate = false) {
  clearTimeout(toastTimer);
  const node = $("#toast");
  const opacity = getComputedStyle(node).opacity;
  toastAnimation?.cancel();
  toastAnimation = null;
  const finish = () => {
    node.hidden = true;
    content.classList.remove("has-toast");
  };
  if (node.hidden || immediate || reducedMotion.matches) {
    finish();
    return;
  }
  const animation = node.animate(
    [{ opacity, transform: "translateY(0)" }, { opacity: 0, transform: "translateY(3px)" }],
    { duration: 160, easing: "ease-in", fill: "forwards" },
  );
  toastAnimation = animation;
  animation.finished.then(() => {
    if (toastAnimation !== animation) return;
    finish();
    animation.cancel();
    toastAnimation = null;
  }).catch(() => {});
}
export function showPage(username, tab, profile) {
  $("#tabs").hidden = profile;
  $("#account").hidden = !username;
  text($("#account .avatar"), Array.from(username || "")[0]?.toUpperCase());
  text($("#account .username"), username);
  content.classList.toggle("onboarding", profile);
  pages.hidden = profile;
  $("#profile-panel").hidden = !profile;
  if (profile) return;
  document.body.style.setProperty("--page-index", tabOrder.indexOf(tab));
  for (const button of document.querySelectorAll(".tab")) {
    const selected = button.dataset.tab === tab;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-current", selected ? "page" : "false");
  }
  for (const page of pages.children) {
    const selected = page.dataset.page === tab;
    page.inert = !selected;
    page.setAttribute("aria-hidden", String(!selected));
  }
}

export function renderProfile(name, error) {
  dismissToast(true);
  const panel = $("#profile-panel");
  if (!$("#profile-form")) panel.innerHTML = `
    <form class="profile" id="profile-form">
      <div class="profile-icon">${icon("user")}</div>
      <h2>设置用户名</h2>
      <div class="name-field">
        <input id="username" aria-label="用户名" maxlength="32" required autocomplete="off">
        <button type="button" data-action="shuffle" title="随机用户名" aria-label="随机用户名">${icon("shuffle")}</button>
      </div>
      <div class="inline-error" role="alert" hidden></div>
      <button class="primary" type="submit">开始使用</button>
    </form>`;
  if ($("#username").value !== name) $("#username").value = name;
  $(".inline-error", panel).hidden = !error;
  text($(".inline-error", panel), error);
}
