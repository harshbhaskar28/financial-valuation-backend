const day = 86400000;
const fact = (start, end, val, form = '10-Q', filed = '2026-01-01') => ({ ...(start && { start }), end, val, form, filed });
const usd = (...facts) => ({ units: { USD: facts } });

const quarters = [
  ['2025-01-01', '2025-03-31'], ['2025-04-01', '2025-06-30'],
  ['2025-07-01', '2025-09-30'], ['2025-10-01', '2025-12-31']
];

// Calendar-year filer: 10-Qs for Q1-Q3, Q4 only inside the 10-K, cash flow reported year to date
function companyFacts() {
  const income = values => usd(
    ...quarters.slice(0, 3).map(([s, e], i) => fact(s, e, values[i])),
    fact('2025-01-01', '2025-09-30', values[0] + values[1] + values[2]),
    fact('2025-01-01', '2025-12-31', values.reduce((a, b) => a + b), '10-K')
  );
  const ytd = values => usd(...quarters.map(([, e], i) => fact(
    '2025-01-01', e, values.slice(0, i + 1).reduce((a, b) => a + b), i === 3 ? '10-K' : '10-Q'
  )));
  const instant = values => usd(...quarters.map(([, e], i) => fact(null, e, values[i])));
  return {
    facts: {
      dei: { EntityCommonStockSharesOutstanding: { units: { shares: [{ end: '2026-01-15', val: 101, filed: '2026-02-01' }] } } },
      'us-gaap': {
        Revenues: income([100, 110, 120, 130]),
        CostOfRevenue: income([60, 65, 70, 75]),
        SellingGeneralAndAdministrativeExpense: income([10, 10, 10, 10]),
        OperatingIncomeLoss: income([20, 25, 30, 35]),
        NetIncomeLoss: income([15, 18, 21, 24]),
        DepreciationDepletionAndAmortization: ytd([5, 5, 5, 5]),
        NetCashProvidedByUsedInOperatingActivities: ytd([30, 32, 34, 36]),
        PaymentsToAcquirePropertyPlantAndEquipment: ytd([8, 8, 8, 8]),
        WeightedAverageNumberOfDilutedSharesOutstanding: {
          units: { shares: [...quarters.map(([s, e]) => fact(s, e, 100)), fact('2025-01-01', '2025-12-31', 100, '10-K')] }
        },
        CashAndCashEquivalentsAtCarryingValue: instant([40, 45, 50, 55]),
        LongTermDebtNoncurrent: instant([200, 200, 190, 180]),
        LongTermDebtCurrent: instant([10, 10, 10, 10]),
        CommercialPaper: instant([5, 5, 5, 5]),
        StockholdersEquity: instant([300, 310, 320, 330])
      }
    }
  };
}

const unix = date => Math.floor(Date.parse(date) / 1000);

function chart(url) {
  const symbol = decodeURIComponent(new URL(url).pathname.split('/').pop());
  if (symbol === 'ZZZZ') return { status: 404, body: {} };
  if (symbol === '^TNX') return { body: { chart: { result: [{ meta: { regularMarketPrice: 4.5, regularMarketTime: unix('2026-02-02') } }] } } };
  if (url.includes('interval=1mo')) {
    const timestamp = Array.from({ length: 40 }, (_, i) => unix('2022-01-15') + i * 31 * day / 1000);
    let price = 100;
    const adjclose = timestamp.map((_, i) => {
      price *= 1 + (symbol === '^GSPC' ? 1 : 2) * (i % 2 ? 0.02 : -0.01);
      return price;
    });
    return { body: { chart: { result: [{ meta: {}, timestamp, indicators: { adjclose: [{ adjclose }] } }] } } };
  }
  return {
    body: {
      chart: {
        result: [{
          meta: {
            regularMarketPrice: 50, chartPreviousClose: 40, currency: 'USD', longName: 'Test Co',
            fiftyTwoWeekHigh: 60, fiftyTwoWeekLow: 30, regularMarketTime: unix('2026-02-02')
          }
        }]
      }
    }
  };
}

const raw = value => ({ raw: value });

const ROUTES = [
  [/fc\.yahoo\.com/, () => ({ status: 404, headers: { 'set-cookie': 'A3=cookie; Path=/' } })],
  [/getcrumb/, () => ({ body: 'crumb' })],
  [/quoteSummary\/TEST/, () => ({
    body: {
      quoteSummary: {
        result: [{
          financialData: {
            targetMeanPrice: raw(60), targetMedianPrice: raw(62), targetHighPrice: raw(75), targetLowPrice: raw(40),
            numberOfAnalystOpinions: raw(12)
          }
        }]
      }
    }
  })],
  [/finance\/chart\//, chart],
  [/finance\/search/, () => ({ body: { quotes: [{ symbol: 'TEST', longname: 'Test Co', quoteType: 'EQUITY', sector: 'Technology', industry: 'Software' }] } })],
  [/recommendationsbysymbol/, () => ({ body: { finance: { result: [{ recommendedSymbols: [{ symbol: 'PEER' }] }] } } })],
  [/fundamentals-timeseries/, () => ({ body: { timeseries: { result: [] } } })],
  [/company_tickers/, () => ({ body: { 0: { cik_str: 1, ticker: 'TEST', title: 'Test Co' }, 1: { cik_str: 2, ticker: 'PEER', title: 'Peer Inc' } } })],
  [/companyfacts\/CIK0000000001/, () => ({ body: companyFacts() })],
  [/submissions\/CIK0000000001/, () => ({ body: { name: 'Test Co', exchanges: ['Nasdaq'], sicDescription: 'Software' } })],
  [/home\.treasury\.gov/, () => ({ body: 'Date,"2 Yr","10 Yr"\n02/02/2026,4.0,4.40\n01/30/2026,3.9,4.30' })]
];

// Stands in for node-fetch; overrides take precedence over the default routes
function fakeFetch(overrides = []) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    const route = [...overrides, ...ROUTES].find(([pattern]) => pattern.test(url));
    const { status = 200, body = {}, headers = {} } = route ? await route[1](url, options) : { status: 404 };
    return {
      status,
      ok: status < 400,
      headers: { get: name => headers[name] ?? null },
      json: async () => body,
      text: async () => body
    };
  };
  impl.calls = calls;
  return impl;
}

module.exports = { companyFacts, fakeFetch };
