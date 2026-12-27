/** 构建器要求数字版本，非升版提交的产物名使用桌面构建标记。 */
const fs = require('node:fs');
const path = require('node:path');
const label = fs.readFileSync(path.join(__dirname, 'dist/version.txt'), 'utf8').trim();
module.exports = {
  extends: './electron-builder.yml',
  ...(!label.includes('.') && { artifactName: '${productName}-' + label + '-${os}-${arch}.${ext}' }),
  extraMetadata: { version: require('../../package.json').version },
};
