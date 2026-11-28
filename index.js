/**
 * Image reading through Zhipu (BigModel) GLM free vision models.
 *
 * The plugin registers one agent tool, `glm_read_image`, and a small settings
 * page (Settings -> 图片识图) that stores the endpoint and the API key.
 *
 * Everything here is dependency-free on purpose: the Host loads this package
 * from a linked workspace directory, so a bare import such as
 * `@deepseek-ai/dsh-tools` would not resolve from that location. Raw JSON
 * Schema tool definitions and Node builtins only.
 */
import { apply as install } from './lib/plugin.js';

export const name = 'dsh-glm-free-image-read';

/** The tool registry is the one service this plugin cannot live without. */
export const inject = ['tools'];

/**
 * Register the tool and, when the profile serves a web UI, the settings routes.
 * @param {object} ctx the plugin context.
 */
export function apply(ctx) {
  install(ctx);
}
