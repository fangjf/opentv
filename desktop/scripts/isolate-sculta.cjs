// Serialized into the afterPack child. A blank PATH still allows Cargo and Homebrew installs.
module.exports = async function isolateSculta() {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const exists = fs.existsSync;
  fs.existsSync = file => !/[\\/]bin[\\/]sculta(?:\.exe)?$/i.test(String(file)) && exists(file);
  syncBuiltinESMExports();
  return () => {
    fs.existsSync = exists;
    syncBuiltinESMExports();
  };
};
