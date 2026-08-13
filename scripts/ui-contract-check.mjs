#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ui = resolve(root, "ui");
const required = [
  "index.html",
  "status.html",
  "tokens.css",
  "base.css",
  "components.css",
  "app.css",
  "catalog.js",
  "status.js",
  "metrics-history.json",
];

const contents = Object.fromEntries(await Promise.all(required.map(async (file) => [
  file,
  await readFile(resolve(ui, file), "utf8"),
])));

const violations = [];
const check = (condition, message) => {
  if (!condition) violations.push(message);
};

for (const page of ["index.html", "status.html"]) {
  const html = contents[page];
  const bootstrap = html.indexOf("localStorage.getItem('ui-theme')");
  const firstStylesheet = html.indexOf('rel="stylesheet"');
  check(bootstrap > 0 && bootstrap < firstStylesheet, `${page}: theme bootstrap must precede CSS`);
  check(!/\sstyle\s*=/iu.test(html), `${page}: inline styles are not pack-agnostic`);
  check(
    !/<(?:link|script|img)[^>]+(?:href|src)=["']https?:/iu.test(html),
    `${page}: external assets are forbidden`,
  );
  check(html.includes('data-theme="light"'), `${page}: missing theme attribute contract`);
  check(html.includes("<main"), `${page}: missing semantic main element`);
  check(html.includes("<nav"), `${page}: missing semantic navigation`);
}

check(contents["index.html"].includes('for="search-query"'), "index.html: search input needs a label");
check(contents["index.html"].includes('role="search"'), "index.html: search form needs its landmark");
check(contents["status.html"].includes("Channels"), "status.html: channel capacity must be visible");
check(contents["tokens.css"].includes(':root[data-theme="light"]'), "tokens.css: light theme missing");
check(contents["tokens.css"].includes(':root[data-theme="dark"]'), "tokens.css: dark theme missing");
check(contents["tokens.css"].includes(":focus-visible"), "tokens.css: visible focus missing");

const appCss = contents["app.css"];
check(!/#[0-9a-f]{3,8}\b|(?:rgb|hsl|oklch)\(/iu.test(appCss), "app.css: literal colour found");
check(!/\b\d+(?:\.\d+)?px\b/u.test(appCss), "app.css: raw pixel dimension found");
check(!/box-shadow\s*:/iu.test(appCss), "app.css: shadows violate the ring-only contract");
for (const match of appCss.matchAll(/(?:^|[;{])\s*(color|background|background-color|border-color|border-(?:top|right|bottom|left)-color)\s*:\s*([^;}]+)/gmu)) {
  check(match[2].includes("var(--"), `app.css: ${match[1]} must use a token`);
}
const tokenNames = new Set([...contents["tokens.css"].matchAll(/(--[a-z0-9-]+)\s*:/giu)].map((match) => match[1]));
for (const match of appCss.matchAll(/var\((--[a-z0-9-]+)/giu)) {
  check(tokenNames.has(match[1]), `app.css: missing token ${match[1]}`);
}
const lightTheme = contents["tokens.css"].match(/:root\[data-theme="light"\][^{]*\{([^}]+)\}/u)?.[1] ?? "";
const darkTheme = contents["tokens.css"].match(/:root\[data-theme="dark"\][^{]*\{([^}]+)\}/u)?.[1] ?? "";
for (const role of [
  "--bg", "--bg-soft", "--surface", "--fg", "--fg-soft", "--rule", "--rule-soft",
  "--accent", "--accent-strong", "--accent-ink", "--accent-tint", "--danger",
]) {
  check(lightTheme.includes(`${role}:`), `tokens.css: ${role} missing in light theme`);
  check(darkTheme.includes(`${role}:`), `tokens.css: ${role} missing in dark theme`);
}

for (const script of ["catalog.js", "status.js"]) {
  check(
    !/(?:\.innerHTML\s*=|insertAdjacentHTML|document\.write)/u.test(contents[script]),
    `${script}: unsafe HTML insertion found`,
  );
}
check(contents["catalog.js"].includes("/discovery/search"), "catalog.js: search endpoint missing");
check(contents["catalog.js"].includes("stellar.expert/explorer/testnet/tx/"), "catalog.js: settlement anchor missing");
check(contents["status.js"].includes('fetch("/health"'), "status.js: health endpoint missing");
check(contents["status.js"].includes("metrics-history.json"), "status.js: metric history missing");

const history = JSON.parse(contents["metrics-history.json"]);
check(Array.isArray(history) && history.length >= 2, "metrics-history.json: before/after history missing");

if (violations.length > 0) {
  for (const violation of violations) process.stderr.write(`ui-contract: ${violation}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("ui-contract: ok\n");
}
