// A CommonJS dependency that requires a Node built-in.
const path = require('node:path')
module.exports = { base: (p) => path.basename(p) }
