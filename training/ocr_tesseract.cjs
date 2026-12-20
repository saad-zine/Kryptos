// Minimal Node runner so the benchmark measures the exact Tesseract.js build the
// web app ships. Prints one JSON object: { runs: [ms...], text, lines }.
// The worker is created once and reused, so only the first run pays model load.
const path = require("node:path");
const T = require(path.resolve(__dirname, "..", "web", "node_modules", "tesseract.js", "src", "index.js"));

(async () => {
  const [image, lang = "eng", runs = "3"] = process.argv.slice(2);
  const worker = await T.createWorker(lang, 1, {
    cachePath: path.resolve(__dirname, "..", ".hf-cache", "tesseract"),
  });
  const timings = [];
  let text = "";
  for (let index = 0; index <= Number(runs); index += 1) {
    const started = Date.now();
    const { data } = await worker.recognize(image);
    const ms = Date.now() - started;
    if (index > 0) timings.push(ms); // run 0 is warm-up: model + traineddata load
    text = data.text;
  }
  await worker.terminate();
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  process.stdout.write(JSON.stringify({ runs: timings, text, lines }));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
