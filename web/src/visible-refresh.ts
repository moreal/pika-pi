import { onCleanup } from "solid-js";

export function refreshWhenVisible(refresh: () => void, ready: () => boolean) {
  const check = () => {
    if (!document.hidden && ready()) refresh();
  };
  const timer = window.setInterval(check, 5_000);
  document.addEventListener("visibilitychange", check);
  window.addEventListener("focus", check);
  onCleanup(() => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("focus", check);
  });
}
