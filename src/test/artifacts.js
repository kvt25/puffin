// Optional test transcripts. Cloud VMs collect /opt/cursor/artifacts; other
// machines fall back to a temp dir so yarn test does not fail with EACCES.
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLOUD_ARTIFACTS_DIR = '/opt/cursor/artifacts';

function isWritableDir(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function resolveArtifactsDir(options = {}) {
  const envDir = options.envDir !== undefined ? options.envDir : process.env.PUFFIN_ARTIFACTS_DIR;
  if (envDir) {
    fs.mkdirSync(envDir, { recursive: true });
    return envDir;
  }
  const cloudDir = options.cloudDir || CLOUD_ARTIFACTS_DIR;
  if (fs.existsSync(cloudDir) && isWritableDir(cloudDir)) {
    return cloudDir;
  }
  const fallback = path.join(os.tmpdir(), 'puffin-artifacts');
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

function writeArtifact(name, text) {
  try {
    const dir = resolveArtifactsDir();
    fs.writeFileSync(path.join(dir, name), text);
  } catch { /* artifact dir is optional outside the cloud VM */ }
}

module.exports = { resolveArtifactsDir, writeArtifact, CLOUD_ARTIFACTS_DIR };
