/*
 * Theme switching. The IIFE at the bottom of this comment must be pasted
 * INLINE in <head>, BEFORE the stylesheet link, and must never be deferred —
 * a theme applied after first paint means a white flash on every navigation
 * for every dark-mode user.
 *
 * <script>(function(){try{
 *   var s=localStorage.getItem('ui-theme');
 *   var t=(s==='light'||s==='dark')?s:(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');
 *   document.documentElement.setAttribute('data-theme',t);
 * }catch(e){document.documentElement.setAttribute('data-theme','light');}})();</script>
 */

export function getTheme() {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

export function setTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  try {
    localStorage.setItem("ui-theme", theme);
  } catch {
    /* private mode — the theme still applies for this session */
  }
}

export function toggleTheme() {
  setTheme(getTheme() === "dark" ? "light" : "dark");
}

/**
 * Follow the OS until the user makes an explicit choice, then stop following.
 */
export function followSystemTheme() {
  const media = matchMedia("(prefers-color-scheme: dark)");
  const onChange = (event) => {
    let stored = null;
    try {
      stored = localStorage.getItem("ui-theme");
    } catch {
      /* ignore */
    }
    if (!stored) document.documentElement.setAttribute("data-theme", event.matches ? "dark" : "light");
  };
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}
