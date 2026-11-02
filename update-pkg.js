const fs = require("fs");
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
pkg.bin = "index.js";
pkg.pkg = {
  "assets": ["node_modules/**/*"],
  "targets": ["node18-win-x64"]
};
fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2), "utf8");
console.log("package.json updated successfully!");
