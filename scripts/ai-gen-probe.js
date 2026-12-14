/* 临时探针：真实调用本机 magpie，验证「提示词 → 模型 → 解析 → 校验」整条链路。
 * 只在开发机上手动跑，不进 run-all（依赖本机模型，不能当 CI 门禁）。
 * 用法：TL_EVAL=scripts/ai-gen-probe.js electron .
 */
(async () => {
  const { generateStrategy, buildContext, describeSpec } = await import('./js/aiStrategy.js');
  const n = 200;
  const bars = [];
  let px = 60000;
  for (let i = 0; i < n; i += 1) {
    px = px * (1 + Math.sin(i / 9) * 0.004 + 0.0008);
    const o = px * 0.999;
    const c = px;
    bars.push({
      t: 1700000000 + i * 3600,
      o, h: Math.max(o, c) * 1.004, l: Math.min(o, c) * 0.996, c, v: 100 + (i % 7) * 10,
    });
  }
  const ctx = buildContext({ symbol: 'BTCUSDT', interval: '1h', bars });
  const prompt = '20 日均线上穿 60 日均线时买入，跌破入场价 2% 止损，涨 6% 止盈';
  const t0 = Date.now();
  const res = await generateStrategy(prompt, ctx);
  return {
    ms: Date.now() - t0,
    ok: res.ok,
    errors: res.errors,
    warnings: res.warnings,
    spec: res.spec && {
      name: res.spec.name,
      engine: res.spec.engine,
      type: res.spec.type,
      confidence: res.spec.confidence,
      params: res.spec.params.map((p) => `${p.key}=${p.value}${p.unit}`),
      hasEntry: !!res.spec.entry,
      exit: res.spec.exit,
      rules: describeSpec(res.spec),
    },
  };
})();
