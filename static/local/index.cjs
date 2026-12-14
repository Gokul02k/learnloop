// Loads the on-device engine in Node, for tests. The app loads the same files with <script>.
for (const file of ["util", "sm2", "quiz", "llm", "youtube", "engine", "router", "device"]) require(`./${file}.js`);
module.exports = globalThis.LL;
