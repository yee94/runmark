import { copyFile, mkdir } from "node:fs/promises";

const source = new URL("../server/public/", import.meta.url);
const destination = new URL("./dist/", import.meta.url);
const files = [
  "favicon.ico", "apple-touch-icon.png",
  "projects/index.html", "projects/board.css", "projects/board.js",
  "projects/yuri/icon.webp", "projects/yuri/wordmark.svg", "projects/yuri/header.css",
  "modules/model-format.js", "modules/model-icons.js",
  ...["gpt", "claude", "gemini", "grok", "deepseek", "kimi", "qwen", "glm", "doubao", "unknown"]
    .map((icon) => `model-icons/${icon}.svg`),
];

await Promise.all(["projects/yuri/", "modules/", "model-icons/"].map((directory) =>
  mkdir(new URL(directory, destination), { recursive: true }),
));
await Promise.all(files.map((file) => copyFile(new URL(file, source), new URL(file, destination))));
await copyFile(new URL("projects/index.html", source), new URL("index.html", destination));
