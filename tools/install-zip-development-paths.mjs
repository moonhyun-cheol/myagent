// Shared by the install ZIP staging filter and the final ZIP inventory check.
export function isInstallZipDevelopmentPath(relativePath) {
  const normalized = relativePath.replaceAll('\\', '/').toLowerCase();
  return normalized.split('/').some((part) =>
    ['.myagent-debug', '.rulebook-link.yml', '.build', 'tsconfig.tsbuildinfo'].includes(part))
    || /^shell\/cqrpa\.updater\/(bin|obj)(\/|$)/.test(normalized);
}
