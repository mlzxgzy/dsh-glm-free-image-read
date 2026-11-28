/**
 * Where a relative image path means.
 *
 * Every other DSH file tool resolves a relative path against the Session's
 * working directory, so this one must too: an agent that just wrote
 * `out/page.png` should be able to read it back with the same spelling. The
 * working-directory service is looked up lazily (`ctx.get`) and is optional: a
 * headless composition without it falls back to the process directory, and the
 * error message always names the absolute path that was tried.
 */
import { isAbsolute, join, resolve as resolvePath } from 'node:path';

/**
 * Ask the working-directory service for the Session's current directory.
 *
 * @param {object} ctx plugin context.
 * @param {object} [exec] tool execution carrying the agent and its signal.
 * @returns {Promise<string>} an absolute directory; `process.cwd()` when unknown.
 */
export async function sessionCwd(ctx, exec) {
  const service = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined;
  if (service === undefined || typeof service.ensure !== 'function' || exec?.agent === undefined) {
    return process.cwd();
  }
  try {
    const cwd = await service.ensure(exec.agent, exec.signal);
    return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : process.cwd();
  } catch {
    return process.cwd();
  }
}

/**
 * Resolve one path spelling into an absolute path.
 *
 * @param {string} raw user-supplied path, with or without `./` or `..`.
 * @param {string} [cwd] directory relative paths start at.
 * @returns {{path: string, relative: boolean, tried: string[]}} the absolute
 *   path and the alternatives that were considered, for the error message.
 */
export function resolveImagePath(raw, cwd) {
  const value = String(raw).trim();
  const base = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd();
  if (isAbsolute(value)) return { path: value, relative: false, tried: [value] };
  const primary = resolvePath(base, value);
  // `resolvePath` already collapses `..`; keep the joined form as a second
  // candidate only when the two spellings differ (a symlinked cwd, mostly).
  const tried = primary === join(base, value) ? [primary] : [primary, join(base, value)];
  return { path: primary, relative: true, tried };
}

/**
 * Render a path for a message, shortening the session directory to `./`.
 * @param {string} path absolute path.
 * @param {string} [cwd] session directory.
 * @returns {string} presentable path.
 */
export function displayPath(path, cwd) {
  if (typeof cwd === 'string' && cwd !== '' && path.startsWith(`${cwd}/`)) {
    return `.${path.slice(cwd.length)}`;
  }
  return path;
}
