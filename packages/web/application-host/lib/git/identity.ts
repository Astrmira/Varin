import os from 'node:os';
import { runGitCommand } from './commands.js';
import { normalizeDirectoryPath } from './repository.js';
import type { GitIdentityInput } from './types.js';

const identityKeys = ['user.name', 'user.email', 'core.sshcommand'] as const;
const identityPattern = '^(user[.](name|email)|core[.]sshcommand)$';

function requireDirectory(directory: string): string {
  const cwd = normalizeDirectoryPath(directory);
  if (!cwd) throw new Error('Git directory is required');
  return cwd;
}

const gitConfig = (cwd: string, ...args: string[]) => runGitCommand(cwd, ['config', ...args], { env: process.env });

async function readIdentity(cwd: string, scope: '--local' | '--global'): Promise<Map<string, string>> {
  const result = await gitConfig(cwd, scope, '--null', '--get-regexp', identityPattern);
  const fields = new Map<string, string>();
  if (!result.success) return fields;
  // Git separates each key from its value with a newline and terminates the
  // entry with NUL. Splitting on lines would truncate multiline values.
  for (const entry of result.stdout.split('\0')) {
    const separator = entry.indexOf('\n');
    if (separator !== -1) fields.set(entry.slice(0, separator), entry.slice(separator + 1));
  }
  return fields;
}

function projectIdentity(read: (key: typeof identityKeys[number]) => string | undefined) {
  const [name, email, ssh] = identityKeys;
  return { userName: read(name) || null, userEmail: read(email) || null, sshCommand: read(ssh) || null };
}

export async function getGlobalIdentity() {
  const fields = await readIdentity(os.homedir(), '--global');
  return projectIdentity(key => fields.get(key));
}

export async function getCurrentIdentity(directory: string) {
  const cwd = requireDirectory(directory);
  const local = await readIdentity(cwd, '--local');
  const global = identityKeys.some(key => !local.has(key)) ? await readIdentity(cwd, '--global') : undefined;
  return projectIdentity(key => local.get(key) ?? global?.get(key));
}

export async function hasLocalIdentity(directory: string) {
  const fields = await readIdentity(requireDirectory(directory), '--local');
  return Boolean(fields.get('user.name') || fields.get('user.email'));
}

export function buildSshCommand(sshKeyPath: string): string {
  let key = sshKeyPath;
  if (process.platform === 'win32') {
    key = key.replace(/\\/g, '/').replace(/^([A-Za-z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`);
  }
  if (/[`$!"';&|<>(){}[\]*?#~]/.test(key)) {
    throw new Error(`SSH key path contains invalid characters: ${sshKeyPath}`);
  }
  return `ssh -i '${key}' -o IdentitiesOnly=yes`;
}

export async function setLocalIdentity(directory: string, profile: GitIdentityInput) {
  const cwd = requireDirectory(directory);
  const set = async (key: string, value: string) => {
    const result = await gitConfig(cwd, '--local', '--', key, value);
    if (!result.success) throw new Error(result.message || `Unable to set Git config ${key}`);
  };
  const unset = (key: string) => gitConfig(cwd, '--local', '--unset', key);

  await set('user.name', profile.userName);
  await set('user.email', profile.userEmail);

  const authType = profile.authType || 'ssh';
  if (authType === 'ssh' && profile.sshKey) {
    await set('core.sshCommand', buildSshCommand(profile.sshKey));
    await unset('credential.helper');
  } else if (authType === 'token' && profile.host) {
    await set('credential.helper', 'store');
    await unset('core.sshCommand');
  }

  if (profile.signCommits === true && typeof profile.signingKey === 'string' && profile.signingKey.trim()) {
    await set('gpg.format', 'ssh');
    await set('user.signingkey', profile.signingKey.trim());
    await set('commit.gpgsign', 'true');
  }
  return true;
}
