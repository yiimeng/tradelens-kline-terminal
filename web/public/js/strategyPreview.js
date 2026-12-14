/* 「预览」用的计划挂单计算：纯函数、无 DOM，可 Node 单测。
 *
 * 语义（用户口径）：
 *   - 预览 = 按当前「新单参数」+ 现价，把一张新单**计划要挂的全部档位**列出来，
 *     不创建策略单、不动资金、不扫历史。
 *   - 首单是市价单：点「创建」那一刻就按现价成交，**不会挂在图上**，
 *     所以它只在清单里以「立即成交」出现，不参与图上画线。
 *   - 加仓档：加仓2 = 现价×(1−跌幅)，之后逐档再乘 (1−跌幅)；金额用 layerAmount。
 *   - 止盈：按「只持有首单」的含费保本价 ×(1+止盈幅度)，与刚创建那刻的埋单一致。
 *   - 图上最多画 MAX_VISIBLE_LEVELS 条加仓线（和实盘预挂档位数同源），止盈始终保留。
 */
import { layerAmount, takeProfitPrice } from './strategies.js';

/** 计划档位清单：按价位从高到低（首单 → 加仓2..N → 止盈） */
export function plannedLines(p, px) {
  const out = [];
  if (!Number.isFinite(px) || px <= 0) return out;
  const feeRate = p.feePct / 100;
  const drop = p.dropPct / 100;
  const maxLayers = Math.max(1, Math.round(p.maxLayers));

  // 首单：市价，创建即成交，图上不画
  out.push({
    kind: 'base', price: px, label: '首单', layer: 1,
    amount: p.baseOrder, pending: false, preview: true,
  });

  for (let layer = 2; layer <= maxLayers && layer <= 200; layer += 1) {
    const price = px * (1 - drop) ** (layer - 1);
    const amount = layerAmount(p, layer);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(amount)) break;
    out.push({
      price, kind: 'add', label: `加仓${layer}`, layer, amount,
      pending: layer > 2, preview: true,
    });
  }

  const qty = p.baseOrder / px;
  const buyFees = p.baseOrder * feeRate;
  const tpPrice = takeProfitPrice(p.baseOrder, buyFees, qty, feeRate, p.takeProfitPct);
  if (Number.isFinite(tpPrice)) {
    out.push({ price: tpPrice, kind: 'tp', label: '止盈', amount: 0, pending: false, preview: true });
  }
  return out;
}

/**
 * 图上要画的线：首单剔除（已成交不挂单），加仓档封顶 maxVisible，止盈始终保留。
 * 返回的条数与实盘「1 层持仓 + maxVisible 档加仓 + 1 条止盈」一致。
 */
export function chartPreviewLines(planned, maxVisible) {
  const list = Array.isArray(planned) ? planned : [];
  const adds = list.filter((l) => l.kind === 'add').slice(0, Math.max(0, maxVisible));
  const tps = list.filter((l) => l.kind === 'tp' && Number.isFinite(l.price));
  return adds.concat(tps);
}
