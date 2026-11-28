/**
 * Wiring: one tool registration and, under a web profile, the settings routes.
 *
 * Both are effects of the plugin's own context, so unloading or reloading the
 * bundle removes them. The web server is optional (a headless profile has
 * none), so the routes ride a scoped `ctx.inject`.
 */
import { registerRoutes } from './routes.js';
import { readConfig } from './store.js';
import { registerTool } from './tool.js';

/**
 * Install the plugin's registrations.
 * @param {object} ctx plugin context.
 */
export function apply(ctx) {
  /** Current tool registration, replaced when the configured name changes. */
  let disposeTool;
  /** The name the current registration was made under. */
  let toolName;

  /**
   * (Re)register the tool when its configured name changed. Called at startup
   * and after the settings page saves, so renaming takes effect without a
   * plugin reload.
   * @returns {Promise<void>} settles when the registry is current.
   */
  async function syncTool() {
    let name;
    try {
      const { settings } = await readConfig();
      name = settings.toolName;
    } catch {
      name = 'glm_read_image';
    }
    if (name === toolName && disposeTool !== undefined) return;
    try {
      disposeTool?.();
    } catch {
      // The registry may already have dropped it.
    }
    disposeTool = undefined;
    try {
      disposeTool = await registerTool(ctx);
      toolName = name;
    } catch (error) {
      console.error(`[glm-free-image-read] 工具注册失败（${name}）：${error?.message ?? error}`);
    }
  }

  const ready = syncTool();
  ctx.effect(() => () => {
    try {
      disposeTool?.();
    } catch {
      // Already gone.
    }
    disposeTool = undefined;
  }, 'glm-free-image-read: tool registration');

  // The settings page exists only where the profile serves a web UI.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      let dispose;
      try {
        dispose = registerRoutes(scope, { onChange: () => void syncTool() });
      } catch (error) {
        console.error(`[glm-free-image-read] 设置接口注册失败：${error?.message ?? error}`);
        return;
      }
      scope.effect(() => () => {
        try {
          dispose?.();
        } catch {
          // Already gone.
        }
      }, 'glm-free-image-read: settings routes');
    });
  }

  // A failed first registration must not leave an unhandled rejection behind.
  void ready.catch(() => {});
}
