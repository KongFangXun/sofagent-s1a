'use strict';

/**
 * ECE：等宽十档，按档内样本数加权 |平均正确率 − 平均置信度|。
 * Equal-width ten-bin ECE, weighted by bin population.
 * 分档表一并返回，阈值标定要用它。
 * The per-bin table is returned as well because threshold calibration consumes it.
 */

const BINS = 10;

/** 置信度落在第几档 / which bin a confidence falls into */
function binOf(conf) {
  return Math.min(BINS - 1, Math.max(0, Math.floor(conf * BINS)));
}

/** 算 ECE 与分档表 / compute ECE and the bin table */
function compute(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) return { ece: 0, bands: [] };
  const bins = Array.from({ length: BINS }, (_, index) => ({
    band: index, n: 0, conf: 0, correct: 0,
  }));
  for (const pair of pairs) {
    const bin = bins[binOf(pair.conf)];
    bin.n += 1;
    bin.conf += pair.conf;
    bin.correct += pair.correct ? 1 : 0;
  }
  let ece = 0;
  for (const bin of bins) {
    if (bin.n === 0) continue;
    const avgConf = bin.conf / bin.n;
    const avgAcc = bin.correct / bin.n;
    ece += (bin.n / pairs.length) * Math.abs(avgAcc - avgConf);
  }
  return {
    ece,
    bands: bins.map((bin) => ({
      band: bin.band,
      n: bin.n,
      conf: bin.n === 0 ? null : Number((bin.conf / bin.n).toFixed(4)),
      acc: bin.n === 0 ? null : Number((bin.correct / bin.n).toFixed(4)),
    })),
  };
}

module.exports = { compute, binOf, BINS };
