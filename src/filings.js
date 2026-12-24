// Locates a filer's latest 10-K/10-Q on SEC EDGAR and pulls the passages that explain its results
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const TABLE_START = '\u0001';
const TABLE_END = '\u0002';
const MAX_EXCERPT = 900;

const decode = text => text
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z]+);/gi, (match, name) => ENTITIES[name.toLowerCase()] ?? match);

function toLines(html) {
  const text = decode(html
    .replace(/<ix:header>[\s\S]*?<\/ix:header>/gi, '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/<table\b/gi, `\n${TABLE_START}<table`)
    .replace(/<\/table>/gi, `\n${TABLE_END}`)
    .replace(/<\/?(p|div|tr|li|h[1-6]|br)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' ')
    .replace(/<[^>]*>/g, ''));

  let depth = 0;
  const lines = [];
  for (const raw of text.split('\n')) {
    depth += raw.split(TABLE_START).length - 1;
    const table = depth > 0;
    depth -= raw.split(TABLE_END).length - 1;
    const line = raw.replaceAll(TABLE_START, '').replaceAll(TABLE_END, '').replace(/\s+/g, ' ').trim();
    if (line) lines.push({ text: line, table });
  }
  return lines;
}

const RUNNING_HEADER = /^(part [iv]+|item \d+[a-c]?([,.]? ?\d*[a-c]?)*$|management.s discussion and analysis|notes to |table of contents|\(?continued|\d+$)/i;

const isProse = text => text.length >= 100 && /[.!?]["”)]?$/.test(text)
  && text.replace(/[^a-z]/gi, '').length / text.length > 0.65;

// Table of contents entries repeat each heading, so a real heading is one that prose follows
const startsSection = (lines, i) => lines.slice(i + 1, i + 40).some(l => isProse(l.text));

// The longest run from a matching heading to the next end marker
function section(lines, start, end) {
  let best = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].text.length > 200 || !start.test(lines[i].text) || !startsSection(lines, i)) continue;
    let j = i + 1;
    while (j < lines.length && !(lines[j].text.length <= 200 && end.test(lines[j].text))) j++;
    if (j - i > best.length) best = lines.slice(i, j);
  }
  return best;
}

const BOUNDS = {
  '10-K': {
    mdna: [/^(item\s*7\s*[.:—–-]?\s*)?management.s discussion and analysis/i, /^item\s*(7a|8)\s*[.:—–-]?\s*(quantitative|financial statements)/i],
    footnotes: [/^notes to (the )?(consolidated )?financial statements/i, /^item\s*9a?\s*[.:—–-]?\s*(changes|controls)/i]
  },
  '10-Q': {
    mdna: [/^(item\s*2\s*[.:—–-]?\s*)?management.s discussion and analysis/i, /^item\s*(3\s*[.:—–-]?\s*quantitative|4\s*[.:—–-]?\s*controls)/i],
    footnotes: [/^notes to (the )?(condensed )?(consolidated )?(condensed )?financial statements/i, /^(item\s*2\s*[.:—–-]?\s*management.s discussion|item\s*4\s*[.:—–-]?\s*controls)/i]
  }
};

// Prose paragraphs, each labelled with the closest subheading above it
function paragraphs(lines) {
  const result = [];
  let heading = null;
  let open = null;
  for (const { text, table } of lines) {
    if (RUNNING_HEADER.test(text) && text.length < 120) continue;
    // Page breaks split sentences; the continuation starts in lower case
    if (open && /^[a-z(]/.test(text)) {
      open.text = `${open.text} ${text}`;
    } else if (text.length >= 100) {
      open = { heading, text };
      result.push(open);
    } else {
      open = null;
      if (!table && /^[A-Z]/.test(text) && !/[.:;,$%]$/.test(text) && /[a-z]{3}/i.test(text)) heading = text;
      continue;
    }
    if (isProse(open.text)) open = null;
  }
  return result.filter(p => isProse(p.text));
}

// Sections of one filing; filers that reorganise the 10-K around their own headings are read whole
function parseFiling(html, form) {
  const lines = toLines(html);
  const bounds = BOUNDS[form];
  const mdna = paragraphs(section(lines, ...bounds.mdna));
  const footnotes = paragraphs(section(lines, ...bounds.footnotes));
  // An index or exhibit list can match the MD&A heading; the real section explains movements
  if (mdna.length >= 8 && mdna.some(p => CAUSAL.test(p.text) && CHANGE.test(p.text))) return { mdna, footnotes, wholeDocument: false };
  return { mdna: paragraphs(lines), footnotes, wholeDocument: true };
}

const TOPICS = {
  revenue: /(?<!(cost of|percentage of|percent of|% of) (net |total )?)\b(net sales|revenues?|comparable sales)\b/i,
  cost: /\b(cost of (net )?(sales|revenues?|goods sold)|operating expenses?|noninterest expense|selling, general|research and development (expense|cost))/i,
  margin: /(?<!cash provided by )\b(gross margin|operating margin|gross profit|operating income|ebitda|gross profit rate)\b/i,
  workingCapital: /\b(working capital|inventor(y|ies)|accounts receivable|receivables|accounts payable|deferred revenue|unearned revenue|contract liabilities)\b/i,
  capex: /\b(capital expenditures?|capital spending|capital investments?|property(,| and) (plant and )?equipment|data cent(er|re)s)\b/i,
  fcf: /\b(free cash flow|operating cash flows?|cash flows? (provided by|from) operati(ng|ons)|cash (provided by|generated by|generated from|from) operati(ng|ons)|operating activities)\b/i
};
const CAUSAL = /\b(due to|driven by|primarily|attributable to|as a result of|reflect(s|ed|ing)?|because|offset by|resulted from)\b/i;
const CHANGE = /\b(increas|decreas|grew|growth|declin|higher|lower(?! of))/i;
const BOILERPLATE = /forward-looking|\b(could|may) (adversely|materially|affect|result|impact)|accounting standards? update|\bASU\b|we are exposed|critical accounting|general corporate purposes/i;

const POLICY = /events or changes in circumstances|\b(is|are) (stated|valued|carried) at\b|\b(is|are) reviewed for (impairment|recoverability)/i;

// Sales and earnings commentary mentions inventories and investment in passing
const BALANCE_TOPICS = new Set(['workingCapital', 'capex', 'fcf']);
const SALES_LEAD = /^[^.]{0,80}\b(revenues?|net sales|operating (income|loss))\b[^.]{0,40}\b(increased|decreased)/i;

function score({ text, heading }, topic) {
  const match = TOPICS[topic].exec(text);
  if (!match || BOILERPLATE.test(text) || POLICY.test(text) || (BALANCE_TOPICS.has(topic) && SALES_LEAD.test(text))) return 0;
  return 1 + (match.index < 150 ? 3 : 0) + (TOPICS[topic].test(heading || '') ? 3 : 0) + (CAUSAL.test(text) ? 4 : 0)
    + (CHANGE.test(text) ? 2 : 0) + (/\$\s?\d|\d\s?%/.test(text) ? 1 : 0);
}

function truncate(text) {
  if (text.length <= MAX_EXCERPT) return text;
  const cut = text.slice(0, MAX_EXCERPT);
  const sentence = cut.lastIndexOf('. ');
  return sentence > MAX_EXCERPT / 3 ? cut.slice(0, sentence + 1) : `${cut.trimEnd()}…`;
}

// The first sentence on the topic and the one after it, which usually carries the reason
function quote(text, topic) {
  const sentences = text.split(/(?<=[.!?])(?<!U\.S\.|Inc\.|No\.)\s+(?=[A-Z“"])/);
  const onTopic = s => TOPICS[topic].test(s);
  const moved = sentences.findIndex(s => onTopic(s) && CHANGE.test(s));
  const start = moved >= 0 ? moved : Math.max(sentences.findIndex(onTopic), 0);
  return sentences.slice(start, start + 2).join(' ');
}

// A bare movement, or accounting policy text, does not say what drove it
const explainsMovement = text => CHANGE.test(text) && CAUSAL.test(text);

const LIMITS = { mdna: 3, footnotes: 1 };

// The best passages per driver topic from each section of a filing
function selectExcerpts(parsed) {
  return Object.fromEntries(Object.keys(TOPICS).map(topic => [topic, Object.entries(LIMITS).flatMap(([name, limit]) => parsed[name]
    .map((p, index) => ({ ...p, index, score: score({ ...p, text: truncate(p.text) }, topic) }))
    // Filers often repeat a paragraph across sections; filing order breaks ties,
    // since MD&A leads with its headline explanations
    .filter((p, index) => p.score >= 5 && (name === 'footnotes' || CHANGE.test(p.text)) && parsed[name].findIndex(other => other.text === p.text) === index)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map(p => ({
      section: name === 'mdna' && parsed.wholeDocument ? 'filing-body' : name,
      index: p.index,
      heading: p.heading,
      text: truncate(p.text)
    })))]));
}

const archiveUrl = (cik, accessionNumber, document) =>
  `https://www.sec.gov/Archives/edgar/data/${cik}/${accessionNumber.replaceAll('-', '')}/${document}`;

// Latest 10-K, plus the latest 10-Q only if it covers a later period
function latestFilings(submissions, cik) {
  const recent = submissions?.filings?.recent;
  const find = form => {
    const i = recent?.form?.indexOf(form) ?? -1;
    if (i < 0) return null;
    return {
      form,
      accessionNumber: recent.accessionNumber[i],
      filingDate: recent.filingDate[i],
      reportDate: recent.reportDate[i],
      url: archiveUrl(cik, recent.accessionNumber[i], recent.primaryDocument[i])
    };
  };
  const annual = find('10-K');
  const interim = find('10-Q');
  return [annual, interim && (!annual || interim.reportDate > annual.reportDate) ? interim : null].filter(Boolean);
}

module.exports = { toLines, parseFiling, selectExcerpts, quote, explainsMovement, latestFilings };
