/**
 * Module entry for `@local/easydev/presets/easydev`.
 *
 * Registers the single visible `easydev` preset through the Host's
 * `agentPresets` service without importing DSH internal packages directly.
 */
const kInit = Symbol.for('cordis.init')
const kGroup = Symbol.for('cordis.group')

export default class EasyDevAgentPreset {
  static inject = ['agentPresets']
  /** Let the Loader treat `config.plugins` as a child entry group. */
  static [kGroup] = true

  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
  }

  async * [kInit]() {
    yield await this.ctx.agentPresets.register(this.config)
  }
}
