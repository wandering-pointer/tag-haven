/** 只在打包时向 Electron 应用清单注入项目版本。 */
module.exports = {
  extends: './electron-builder.yml',
  extraMetadata: { version: require('../../package.json').version },
};
