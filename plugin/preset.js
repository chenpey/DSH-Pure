/**
 * Module entry for `@local/dsh-pure/presets/dsh-pure`.
 *
 * Registers the single visible `dsh-pure` preset through the Host's
 * `agentPresets` service without importing DSH internal packages directly.
 */
const kInit = Symbol.for('cordis.init')
const kGroup = Symbol.for('cordis.group')

export default class DshPureAgentPreset {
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
