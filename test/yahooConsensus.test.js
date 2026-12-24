const test = require('node:test');
const assert = require('node:assert/strict');
const { parseQuoteSummary, parseAnalysisPage, parseFinviz } = require('../src/providers/yahoo');

const raw = value => ({ raw: value });
const reply = data => ({ quoteSummary: { result: [data] } });
const payload = reply({
  financialData: {
    targetMeanPrice: raw(20), targetMedianPrice: raw(19), targetHighPrice: raw(30), targetLowPrice: raw(10),
    numberOfAnalystOpinions: raw(14), recommendationKey: 'buy', recommendationMean: raw(2.3)
  },
  recommendationTrend: {
    trend: [{ period: '-1m', strongBuy: 1 }, { period: '0m', strongBuy: 4, buy: 2, hold: 6, sell: 0, strongSell: 2 }]
  },
  earningsTrend: {
    trend: [
      { period: '0q', earningsEstimate: { avg: raw(3) } },
      {
        period: '0y', endDate: '2026-12-31',
        earningsEstimate: { avg: raw(-1.1), low: raw(-2), high: raw(0), numberOfAnalysts: raw(8) },
        revenueEstimate: { avg: raw(5000), low: raw(4500), high: raw(6000), numberOfAnalysts: raw(9) }
      },
      { period: '+1y', endDate: '2027-12-31', earningsEstimate: { avg: raw(0.2) } }
    ]
  }
});
const emptyMetric = { avg: null, low: null, high: null, analystCount: null };

test('quoteSummary normalizes targets, current recommendations and the two fiscal years', () => {
  assert.deepEqual(parseQuoteSummary(payload), {
    mean: 20, median: 19, high: 30, low: 10, analystCount: 14, source: 'yahoo',
    recommendation: { key: 'buy', mean: 2.3, counts: { strongBuy: 4, buy: 2, hold: 6, sell: 0, strongSell: 2 } },
    estimates: {
      currentYear: {
        period: '0y', endDate: '2026-12-31',
        eps: { avg: -1.1, low: -2, high: 0, analystCount: 8 },
        revenue: { avg: 5000, low: 4500, high: 6000, analystCount: 9 }
      },
      nextYear: { period: '+1y', endDate: '2027-12-31', eps: { ...emptyMetric, avg: 0.2 }, revenue: emptyMetric }
    }
  });
});

test('quoteSummary handles absent and partial data without inventing estimates', () => {
  assert.equal(parseQuoteSummary({ quoteSummary: { result: null } }), null);
  assert.equal(parseQuoteSummary(reply({ earningsTrend: { trend: {} } })), null);
  assert.deepEqual(parseQuoteSummary(reply({ financialData: { targetMeanPrice: raw(0), targetMedianPrice: raw(20) } })), {
    mean: null, median: 20, high: null, low: null, analystCount: null,
    source: 'yahoo', recommendation: null, estimates: null
  });
});

test('quoteSummary keeps distinct estimate currencies without treating currency alone as an estimate', () => {
  const trend = [
    { period: '0y', earningsEstimate: { avg: raw(50), currency: 'TWD' },
      revenueEstimate: { avg: raw(5000), estimateCurrency: 'USD' } },
    { period: '+1y', estimateCurrency: 'EUR', earningsEstimate: { avg: raw(60) } }
  ];
  const { estimates } = parseQuoteSummary(reply({ earningsTrend: { trend } }));
  assert.deepEqual(estimates.currentYear.eps, { ...emptyMetric, avg: 50, currency: 'TWD' });
  assert.deepEqual(estimates.currentYear.revenue, { ...emptyMetric, avg: 5000, currency: 'USD' });
  assert.deepEqual(estimates.nextYear.eps, { ...emptyMetric, avg: 60, currency: 'EUR' });
  assert.equal(parseQuoteSummary(reply({ earningsTrend: { estimateCurrency: 'TWD', trend: [{ period: '0y' }] } })), null);
});

test('analysis HTML selects the matching JSON script and skips malformed or unrelated scripts', () => {
  const url = 'https://query1.finance.yahoo.com/v10/finance/quoteSummary/TEST?formatted=true&amp;modules=financialData';
  const data = JSON.stringify({ body: JSON.stringify(payload) });
  const normal = `<script data-url='${url}' type='application/json'>${data}</script>`;
  const malformed = `<script type="application/json" data-url="${url}">{"body":"invalid"}</script>`;
  const unrelated = `<script type="application/json" data-url="/chart/TEST">${data}</script>`;
  assert.deepEqual(parseAnalysisPage(unrelated + malformed + normal), parseQuoteSummary(payload));
  assert.equal(parseAnalysisPage(unrelated + malformed), null);
  assert.equal(parseAnalysisPage(''), null);
});

test('Finviz preserves the mean, score and signed EPS without treating EPS growth as EPS', () => {
  const html = `<table><tr>
    <td><div>EPS next Y</div></td><td>10.97%</td><td><a>Recom</a></td><td><b>2.14</b></td>
    </tr><tr><td><a>Target Price</a></td><td><b>17.31</b></td>
    <td>EPS next Y</td><td><span>&minus;1.89</span></td></tr></table>`;
  assert.deepEqual(parseFinviz(html), {
    mean: 17.31, median: null, high: null, low: null, analystCount: null, source: 'finviz',
    recommendation: { key: null, mean: 2.14, counts: { strongBuy: null, buy: null, hold: null, sell: null, strongSell: null } },
    estimates: {
      currentYear: null,
      nextYear: { period: '+1y', endDate: null, eps: { ...emptyMetric, avg: -1.89 }, revenue: emptyMetric }
    }
  });
  assert.equal(parseFinviz('<tr><td>Target Price</td><td>-</td><td>EPS next Y</td><td>4%</td></tr>'), null);
  assert.equal(parseFinviz(''), null);
});
