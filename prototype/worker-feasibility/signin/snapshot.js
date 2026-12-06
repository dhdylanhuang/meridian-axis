// Financial values stay decimal strings. No browser totals or browser storage.
(() => {
  const el = id => document.getElementById(id);
  let snapshot = null, generation = 0, controller = null;
  let holdingScope = null, activeTab = 'axis-tab';
  const tabTrail = [];
  let history = null, historyRequest = null, historyIndex = 0;
  let historyRetry = null, historyFailures = 0, nextHistoryRead = 0;
  const HISTORY_REFRESH_INTERVAL = 30 * 60_000;
  const HISTORY_RETRY_DELAYS = [1500, 5000, 15000];
  const HISTORY_TEMPORARY_STATES = new Set([
    'funding_evidence_unavailable', 'calculation_timeout', 'calculation_unavailable',
    'calculation_response_invalid', 'performance_service_unavailable', 'performance_service_timeout',
  ]);
  let changesRequest = null, overviewRange = 30, exportRequest = null;
  let riskLoaded = false, riskRequest = null;
  const detailControllers = new Set();
  const tableColumns = new WeakMap();
  const add = (parent, tag, text) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (tag === 'td') {
      const columns = tableColumns.get(parent.parentElement);
      if (columns) {
        node.dataset.column = columns[parent.children.length];
        node.setAttribute('role', 'cell');
      }
    }
    if (tag === 'tr' && tableColumns.has(parent)) node.setAttribute('role', 'row');
    parent.append(node);
    return node;
  };
  const { day: formatDay, timestamp: when } = window.meridianDates;
  function timeCell(row, value, fallback = 'Unavailable') {
    const cell = add(row, 'td', value ? when(value) : fallback);
    if (value) cell.title = value;
    return cell;
  }
  function cancelDetails(){ for (const pending of detailControllers) pending.abort(); detailControllers.clear(); }
  let active = false, loading = false, timer = null, failures = 0, nextRead = 0, nextManual = 0;
  const INTERVAL = 600_000, MAX_BACKOFF = 3_600_000, READ_COOLDOWN = 60_000;
  function schedule(delay = INTERVAL) {
    clearTimeout(timer);
    if (active && !document.hidden) timer = setTimeout(load, Math.max(delay, nextRead - Date.now()));
  }
  function backoff() {
    failures++;
    nextRead = Date.now() + Math.min(MAX_BACKOFF, INTERVAL * 2 ** Math.min(failures - 1, 3));
  }
  function start() {
    active = true;
    if (!document.hidden) {
      void load();
      resumeHistory();
    }
  }
  const amounts = ['total-value','investment-value','available-cash','unrealised-pnl','investment-cost','realised-pnl'];
  function decimal(value, currency) {
    if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)) return 'Unavailable';
    const negative = value.startsWith('-');
    const [whole, fraction] = (negative ? value.slice(1) : value).split('.');
    const formatted = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction === undefined ? '' : '.' + fraction);
    return (negative ? '−' : '') + (currency === 'GBP' ? '£' : '') + formatted + (currency && currency !== 'GBP' ? ' ' + currency : '');
  }
  function setOutcomeTone(node, value, lossMagnitude = false) {
    const nonzero = typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) && /[1-9]/.test(value);
    const tone = !nonzero ? '' : lossMagnitude || value.startsWith('-') ? 'loss' : 'gain';
    node.setAttribute('data-tone', tone);
    return node;
  }
  function outcome(parent, tag, label, value, lossMagnitude = false) {
    return setOutcomeTone(add(parent, tag, label), value, lossMagnitude);
  }
  window.meridianPlanning?.configure(decimal, () => {
    clear();
    window.dispatchEvent(new Event('meridian-session-ended'));
  }, setOutcomeTone);
  function renderCash(data) {
    const container = el('cash-reconciliation');
    container.replaceChildren();
    add(container, 'h2', 'Current balances').className = 'cash-section-heading';
    const current = add(container, 'div');
    current.className = 'metrics cash-balances';
    for (const [label, key] of [['Cash available to trade now','availableToTrade'],['Cash in pies','inPies'],['Reserved for orders','reservedForOrders']]) {
      const card = add(current, 'article');
      if (key === 'availableToTrade') card.className = 'metric-primary';
      add(card, 'h3', label);
      add(card, 'p', decimal(data.cash_components?.[key], data.currency));
    }
    add(container, 'p', `Trading 212 cash as of ${when(data.account_retrieval.retrieval_completed_at)}. Components are shown separately.`).className = 'hint';
    const summary = data.cash_reconciliation, activity = summary?.reported_activity;
    const history = add(container, 'section');
    history.className = 'cash-activity';
    add(history, 'h2', 'Income and funding · year to date').className = 'cash-section-heading';
    if (!activity) {
      add(history, 'p', 'Dividend, interest, deposit and withdrawal amounts are not available in this saved snapshot.');
      return;
    }
    add(history, 'p', `${formatDay(activity.since.slice(0, 10))} to ${formatDay(activity.cutoff.slice(0, 10))} · Trading 212 activity.`).className = 'hint';

    const transactions = {panel: document.createElement('section'), pending:null, opener:null};
    const groups = [
      ['Investment income', [['dividends','Paid dividends & distributions'],['cash_interest','Cash interest'],['lending_interest','Lending interest']]],
      ['Funding and other movements', [['deposits','Deposits'],['withdrawals','Withdrawals'],['fees','Fees'],['transfers','Transfers'],['other','Other cash activity · review']]],
    ];
    const currencies = [...new Set([data.currency, ...activity.totals.map(row=>row.currency)])];
    for (const currency of currencies) {
      add(history, 'h3', currency).className = 'cash-currency';
      const grid = add(history, 'div');
      grid.className = 'cash-activity-grid';
      for (const [title, entries] of groups) {
        const card = add(grid, 'section');
        card.className = 'panel cash-activity-card';
        add(card, 'h4', title);
        const list = add(card, 'dl');
        for (const [category, label] of entries) {
          const total = activity.totals.find(row => row.currency === currency && row.category === category);
          if (category === 'other' && !total) continue;
          const pair = add(list, 'div');
          add(pair, 'dt', label);
          const value = add(pair, 'dd', total ? decimal(total.amount, currency) : 'Not established from captured history');
          if (total && summary.activity_details_available) addActivityButton(value, total, summary, label, transactions);
        }
      }
    }
    const detailPanel = transactions.panel;
    detailPanel.id = 'cash-transactions';
    detailPanel.className = 'panel cash-transactions';
    detailPanel.hidden = true;
    const detailHeader = add(detailPanel, 'header');
    detailHeader.className = 'cash-transactions-header';
    const detailHeading = add(detailHeader, 'h3', 'Transactions');
    detailHeading.tabIndex = -1;
    const close = add(detailHeader, 'button', 'Close transactions');
    close.type = 'button';
    close.className = 'holding-link';
    transactions.heading = detailHeading;
    transactions.box = add(detailPanel, 'div');
    close.addEventListener('click', () => {
      transactions.pending?.abort();
      transactions.pending = null;
      detailPanel.hidden = true;
      transactions.box.replaceChildren();
      transactions.opener?.focus?.();
    });
    history.append(detailPanel);
    const evidence = add(history, 'details');
    evidence.className = 'panel details cash-source';
    add(evidence, 'summary', 'Coverage and methodology');
    const coverage = summary.history_coverage;
    if (coverage?.scope === 'broker_available_history') {
      for (const family of coverage.families) {
        const name = family.family === 'dividends' ? 'Dividend payouts' : 'Cash movements';
        add(evidence, 'p', family.state === 'provider_history_traversed'
          ? `${name}: all available broker pages fetched as of ${when(family.completed_at)}. Earliest captured event: ${family.earliest_observed_at ? when(family.earliest_observed_at) : 'no events returned'}.`
          : `${name}: completed broker history traversal has not been established.`);
      }
      add(evidence, 'p', 'Coverage is the history returned by Trading 212. Complete account-lifetime history is not established; these are not statement-certified totals.');
    }
    if (coverage?.scope !== 'broker_available_history' ||
        coverage.families.some(family => family.state !== 'provider_history_traversed')) {
      add(history, 'p', 'Historical coverage is incomplete/unverified; totals may omit earlier or missing events.').className = 'hint';
    }
    add(evidence, 'p', 'Activity amounts retain Trading 212 signs and currencies. Dividend figures are reported payouts, without inferred gross/net tax treatment. Income and funding may already have been invested or spent; these totals do not describe the composition of today’s cash.');
    if (activity.excluded_conflicts) add(history, 'p', `${activity.excluded_conflicts} conflicting records excluded from these totals; review required.`).className = 'hint';
  }
  function addActivityButton(parent, total, summary, label, transactions) {
    const open = add(parent, 'button', 'View transactions');
    open.type = 'button';
    open.className = 'holding-link';
    open.setAttribute('aria-controls', 'cash-transactions');
    open.setAttribute('aria-label', `View transactions for ${label} in ${total.currency}`);
    async function page(offset) {
      const version = generation;
      transactions.pending?.abort();
      const pending = new AbortController();
      transactions.pending = pending;
      transactions.opener = open;
      detailControllers.add(pending);
      open.disabled = true;
      const {panel, heading, box} = transactions;
      panel.hidden = false;
      heading.textContent = label + ' · ' + total.currency;
      heading.focus?.();
      box.replaceChildren();
      add(box, 'p', 'Loading transactions…');
      const isCurrent = () => version === generation && transactions.pending === pending;
      try {
        const cookies = document.cookie.split(';').map(x=>x.trim()).filter(x=>x.startsWith('__Host-meridian_csrf='));
        const csrf = cookies.length === 1 ? cookies[0].slice(cookies[0].indexOf('=')+1) : '';
        const response = await fetch('/api/v1/portfolio/cash-activity', {method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal:pending.signal,
          headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
          body:JSON.stringify({snapshot_id:summary.source_snapshot_id,input_revision:summary.input_revision,category:total.category,currency:total.currency,offset,limit:20})});
        if (!isCurrent()) return;
        if (response.status === 401 || response.status === 403) { clear(); window.dispatchEvent(new Event('meridian-session-ended')); return; }
        if (!response.ok) {
          box.replaceChildren(); add(box,'p',response.status === 409 ? 'This saved total is no longer available for drill-down. Reload the saved snapshot to continue.' : 'Transactions are unavailable. Your saved total is unchanged.'); return;
        }
        const data = await response.json();
        if (!isCurrent()) return;
        if (data.snapshot_id !== summary.source_snapshot_id || data.input_revision !== summary.input_revision || data.category !== total.category || data.currency !== total.currency || data.offset !== offset || data.total_count !== total.event_count) throw new Error('activity_mismatch');
        box.replaceChildren(); add(box,'p',`${decimal(total.amount,total.currency)} total. Showing ${offset+1}–${offset+data.entries.length} of ${data.total_count} transactions.`);
        const body = exposureTable(box, ['Date and time (London)','Payment / movement','Amount','Trading 212 reference','Source evidence'], `${label} transactions`);
        for(const entry of data.entries){
          const row=add(body,'tr'); timeCell(row, entry.occurred_at); add(row,'td',entry.instrument_label || label);
          add(row,'td',decimal(entry.amount,entry.currency)); add(row,'td',entry.reference);
          const evidence=add(add(row,'td'),'details'); add(evidence,'summary',`Revision ${entry.revision}`);
          add(evidence,'p',`Trading 212 · ${entry.family} · ${entry.provider_type}`);
          add(evidence,'p',`Source ${entry.source_id}; revision ${entry.revision_id || 'initial capture'}; SHA-256 ${entry.digest}`);
        }
        const pages = add(box,'div');
        pages.className = 'cash-pagination';
        if(offset>0){const previous=add(pages,'button','Previous page');previous.type='button';previous.className='holding-link';previous.addEventListener('click',()=>page(Math.max(0,offset-20)));}
        if(offset+data.entries.length<data.total_count){const next=add(pages,'button','Next page');next.type='button';next.className='holding-link';next.addEventListener('click',()=>page(offset+20));}
      } catch(error) {
        if(isCurrent() && error.name !== 'AbortError'){box.replaceChildren();add(box,'p','Transactions are unavailable. Your saved total is unchanged.');}
      } finally {
        detailControllers.delete(pending);
        if (transactions.pending === pending) transactions.pending = null;
        open.disabled = false;
      }
    }
    open.addEventListener('click',()=>page(0));
  }
  function compare(a, b) {
    if (a == null) return b == null ? 0 : -1;
    if (b == null) return 1;
    const parts = [a,b].map(x => x.split('.'));
    const scale = Math.max(parts[0][1]?.length || 0, parts[1][1]?.length || 0);
    const [x,y] = parts.map(([whole, fraction='']) => BigInt(whole + fraction.padEnd(scale, '0')));
    return x < y ? -1 : x > y ? 1 : 0;
  }
  const tabs = [
    ['axis-tab', 'axis-panel', 'AXIS overview'],
    ['holdings-tab', 'holdings-panel', 'Holdings'],
    ['exposures-tab', 'portfolio-exposures', 'Exposures'],
    ['history-tab', 'history-panel', 'History'],
    ['changes-tab', 'changes-panel', 'Portfolio Changes'],
    ['risk-tab', 'risk-panel', 'Risk'],
    ['meridian-tab', 'meridian-panel', 'The Meridian'],
    ['projections-tab', 'projections-panel', 'Projections'],
    ['stress-tab', 'stress-panel', 'Stress Tests'],
    ['cash-tab', 'cash-panel', 'Cash'],
  ];
  const mobilePrimary = new Set(['axis-tab', 'holdings-tab', 'meridian-tab', 'risk-tab']);
  function selectTab(tab, { remember = true, scope = null } = {}) {
    if (remember && activeTab !== tab) tabTrail.push(activeTab);
    activeTab = tab;
    if (tab === 'holdings-tab') {
      if (holdingScope || scope) {
        el('holding-search').value = '';
        el('holding-sort').value = 'value';
      }
      holdingScope = scope;
      renderHoldings();
    }
    const backToHoldings = tab === 'holdings-tab' && holdingScope;
    el('workspace-back').disabled = !backToHoldings && tabTrail.length === 0;
    el('workspace-back').setAttribute('aria-label', backToHoldings ? 'Back to all holdings' : 'Back');
    for (const [other, section, label] of tabs) {
      const selected = other === tab;
      el(other).setAttribute('aria-pressed', String(selected));
      el('mobile-' + other).setAttribute('aria-pressed', String(selected));
      el(section).hidden = !selected;
      if (selected) el('workspace-path').textContent = label;
    }
    el('mobile-more').open = false;
    el('mobile-more-toggle').setAttribute('data-active', String(!mobilePrimary.has(tab)));
    if (tab === 'history-tab') {
      if (history) drawHistory();
      else void loadHistory();
    }
    if (history && (tab === 'axis-tab' || tab === 'history-tab')) resumeHistory();
    if (tab === 'changes-tab') setChangesDates();
    window.meridianDiversification?.setOpen(tab === 'meridian-tab');
    if (tab === 'risk-tab') {
      renderRiskExposure(snapshot);
      if (!riskLoaded && !riskRequest) void loadRisk();
    }
  }
  const historyLabel = point => point.status === 'missing' ? 'No saved snapshot' : 'Saved snapshot unavailable';
  const historyAmount = point => decimal(point.total_value, 'GBP');
  const fundingDays = new Map();
  function historyPlot(canvas) {
    const width = canvas.clientWidth || 960;
    const compact = width < 620;
    const height = compact ? 226 : 264;
    return {width, height, compact, left:compact ? 12 : 175, right:width - (compact ? 12 : 18),
      top:compact ? 30 : 24, bottom:height - 46};
  }
  const historyAxisMoney = new Intl.NumberFormat('en-GB', {
    style:'currency', currency:'GBP', notation:'compact', maximumFractionDigits:1,
  });
  function chartValues(observed) {
    const scale = Math.max(...observed.map(point => point.total_value.split('.')[1]?.length || 0));
    const values = observed.map(point => {
      const [whole, fraction = ''] = point.total_value.split('.');
      return BigInt(whole + fraction.padEnd(scale, '0'));
    });
    return { values, min: values.reduce((a, b) => a < b ? a : b), max: values.reduce((a, b) => a > b ? a : b) };
  }
  function drawHistory() {
    const canvas = el('history-chart');
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;
    const plot = historyPlot(canvas);
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(plot.width * ratio), height = Math.round(plot.height * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, plot.width, plot.height);
    ctx.font = `${plot.compact ? 12 : 13}px system-ui`;
    ctx.fillStyle = '#a1b0c1';
    const points = history.days;
    const plotX = index => plot.left + (plot.right - plot.left) * index / (points.length - 1);
    for (const index of plot.compact ? [0, 44, 89] : [0, 22, 44, 67, 89]) {
      ctx.textAlign = plot.compact && index === 0 ? 'left' : index === 89 ? 'right' : 'center';
      ctx.fillText(formatDay(points[index].date, true), plotX(index), plot.height - 12);
    }
    const observed = points.filter(point => point.status === 'observed');
    if (observed.length) {
      const { values, min, max } = chartValues(observed);
      ctx.textAlign = 'right';
      const middle = (plot.top + plot.bottom) / 2;
      for (const [value, y] of min === max ? [[min, middle]] : [[max, plot.top], [min, plot.bottom]]) {
        const point = observed[values.indexOf(value)];
        if (plot.compact) ctx.fillText(historyAxisMoney.format(Number(point.total_value)), plot.right, y - 6);
        else ctx.fillText(historyAmount(point), plot.left - 10, y + 4, plot.left - 14);
        ctx.fillStyle = '#303d4c';
        ctx.fillRect(plot.left, y, plot.right - plot.left, 1);
        ctx.fillStyle = '#a1b0c1';
      }
      let valueIndex = 0;
      let previous = null;
      for (const [index, point] of points.entries()) {
        if (point.status !== 'observed') { previous = null; continue; }
        const value = values[valueIndex++];
        const y = min === max ? middle : plot.bottom - Number((value - min) * 10000n / (max - min)) / 10000 * (plot.bottom - plot.top);
        const x = plotX(index);
        ctx.fillStyle = '#81d6bf';
        if (previous) {
          ctx.strokeStyle = ctx.fillStyle;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(...previous);
          ctx.lineTo(x, y);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(x, y, index === historyIndex ? 5 : plot.compact ? 1.8 : 2.5, 0, Math.PI * 2);
        ctx.fill();
        previous = [x,y];
      }
    }
    const markWidth = plot.compact ? 2 : 4;
    for (const [index, point] of points.entries()) {
      ctx.fillStyle = point.status === 'observed' ? '#81d6bf' : point.status === 'missing' ? '#586a7d' : '#e9b879';
      ctx.fillRect(plotX(index) - markWidth / 2, plot.height - 35, markWidth, 4);
    }
    ctx.fillStyle = '#e9b879';
    for (const [index, point] of points.entries()) {
      if (fundingDays.has(point.date)) ctx.fillRect(plotX(index) - markWidth / 2, plot.height - 27, markWidth, 5);
    }
    ctx.fillStyle = '#ecf8ee';
    ctx.fillRect(plotX(historyIndex) - 1, plot.height - 41, 2, 12);
  }
  function inspectDay(index) {
    historyIndex = Math.max(0, Math.min(history.days.length - 1, index));
    el('history-previous-day').disabled = historyIndex === 0;
    el('history-next-day').disabled = historyIndex === history.days.length - 1;
    const point = history.days[historyIndex];
    const day = formatDay(point.date) + (point.date === history.end_date ? ' (today so far)' : '');
    el('history-point').textContent = point.status === 'observed'
      ? `${day} UTC · ${historyAmount(point)} · Account captured ${when(point.captured_at)} · Snapshot observed ${when(point.observed_at)}`
      : `${day} UTC · ${historyLabel(point)}`;
    const count = fundingDays.get(point.date);
    if (count) {
      const link = add(el('history-point'), 'a', `View ${count} funding ${count === 1 ? 'transaction' : 'transactions'}`);
      link.className = 'history-funding-link';
      link.href = '#history-funding-' + point.date;
      link.addEventListener('click', () => { el('history-funding').open = true; });
    }
    drawHistory();
  }
  const performanceReasons = {
    missing_valuation:'A saved valuation is missing',
    funding_coverage_unverified:'Funding coverage is unverified for the interval',
    unclassified_or_unsupported_funding:'A movement needs funding classification',
    funding_valuation_order_unknown:'A movement shares the valuation timestamp',
    capture_order_invalid:'Account captures are out of order',
    nonpositive_account_value:'An account value is zero or negative',
    nonpositive_weighted_capital:'Weighted capital is zero or negative',
    nonpositive_growth:'The interval cannot be linked to a return series',
    period_boundary_unavailable:'A required period boundary is missing',
  };
  const periodRange = row => `${formatDay(row.start_date)} to ${formatDay(row.end_date)}`;
  const adjustedReturn = row => row?.return_pct != null
    ? percent(row.return_pct)
    : performanceReasons[row?.reason] || 'No eligible interval in this window';
  function fundingLabel(event) {
    if (event.kind === 'DEPOSIT') return 'Deposit';
    if (event.kind === 'WITHDRAW') return 'Withdrawal';
    return event.kind === 'TRANSFER' ? 'Transfer' : event.kind;
  }
  function compactDateRange(start_date, end_date) {
    const end = formatDay(end_date);
    if (start_date === end_date) return end;
    if (start_date.slice(0, 7) === end_date.slice(0, 7)) return `${Number(start_date.slice(8))}–${end}`;
    return `${formatDay(start_date, start_date.slice(0, 4) === end_date.slice(0, 4))} – ${end}`;
  }
  const compactNumber = new Intl.NumberFormat('en-GB', {maximumFractionDigits:2});
  const chartMoney = new Intl.NumberFormat('en-GB', {minimumFractionDigits:2, maximumFractionDigits:2});
  function compactLabel(value, {currency, unit = '', direction = false, fixed = false} = {}) {
    if (value == null) return '—';
    const number = Number(value);
    const negative = number < 0;
    const sign = negative ? '−' : direction === 'signed' && number > 0 ? '+' : '';
    const tiny = number !== 0 && Math.abs(number) < 0.005;
    const format = fixed && currency === 'GBP' ? chartMoney : compactNumber;
    return `${sign}${tiny ? '<' : ''}${currency === 'GBP' ? '£' : ''}${tiny ? '0.01' : format.format(Math.abs(number))}${unit}`;
  }
  function compactCell(row, value, options = {}) {
    const {currency, unit = '', direction = false} = options;
    if (value == null) return add(row, 'td', '—');
    const label = compactLabel(value, options);
    const cell = direction ? outcome(row, 'td', label, value) : add(row, 'td', label);
    cell.title = decimal(value, currency) + unit;
    return cell;
  }

  function renderBenchmark(section, compare) {
    add(section, 'h3', 'VUAG · S&P 500 benchmark proxy');
    const observed = compare?.state === 'broker_observed';
    if (!observed && compare?.state !== 'qualified_series') {
      add(section, 'p', compare?.state === 'invalid_series'
        ? 'The supplied GBP close series could not be verified.'
        : 'VUAG returns need two saved GBP prices on dates with an eligible portfolio return.');
      return;
    }
    add(section, 'p', `Provisional · ${compare.matched_intervals} of ${compare.eligible_intervals} eligible intervals matched.`);
    add(section, 'p', observed
      ? 'Uses saved Trading 212 GBP holding marks. Quote age and split adjustments are unverified.'
      : `GBP London closing prices · ${compare.source} · reviewed ${when(compare.reviewed_at)}. Account capture and closing times can differ.`);
    if (!compare.intervals.length) return;
    const summary = add(section, 'div');
    summary.className = 'benchmark-summary compact-table';
    const intervals = [...compare.intervals].reverse();
    const body = exposureTable(summary, ['UTC dates', 'Portfolio', 'VUAG', 'Gap'], 'Portfolio and VUAG comparison');
    for (const item of intervals) {
      const row = add(body, 'tr');
      add(row, 'td', compactDateRange(item.start_date, item.end_date));
      compactCell(row, item.portfolio_pct, {unit:'%', direction:true});
      compactCell(row, item.benchmark_pct, {unit:'%', direction:true});
      compactCell(row, item.difference_pp, {unit:' pp', direction:true});
    }

    const details = add(section, 'details');
    add(details, 'summary', 'Exact returns, prices and capture times');
    const evidence = exposureTable(details, ['UTC dates', 'Exact returns', 'Account captures (London)',
      observed ? 'VUAG captures (London)' : 'VUAG closes (London)'], 'VUAG capture evidence');
    for (const item of intervals) {
      const row = add(evidence, 'tr');
      add(row, 'td', compactDateRange(item.start_date, item.end_date));
      const figures = add(row, 'td');
      outcome(figures, 'small', `Portfolio ${percent(item.portfolio_pct)}`, item.portfolio_pct);
      outcome(figures, 'small', `VUAG ${percent(item.benchmark_pct)}`, item.benchmark_pct);
      if (item.difference_pp != null) {
        outcome(figures, 'small', `Gap ${decimal(item.difference_pp)} pp`, item.difference_pp);
      } else {
        add(figures, 'small', item.reason === 'portfolio_capture_date_mismatch' ? 'Account capture crossed UTC date'
          : observed ? 'VUAG capture missing' : 'Benchmark endpoint missing');
      }
      const captures = add(row, 'td');
      for (const at of [item.portfolio_start_at, item.portfolio_end_at]) add(captures, 'small', when(at));
      const marks = add(row, 'td');
      for (const mark of [item.start_mark, item.end_mark]) {
        add(marks, 'small', mark ? `${decimal(mark.price_gbp, 'GBP')} · ${when(mark.at)}` : 'Missing');
      }
    }
  }
  function riskValue(parent, tag, value, options = {}) {
    const {currency, unit = '', direction = false, suffix = '', fallback = 'Unavailable'} = options;
    const node = add(parent, tag, value == null ? fallback : compactLabel(value, options) + suffix);
    if (direction) setOutcomeTone(node, value, direction === 'loss');
    if (value != null) node.title = (direction === 'signed' ? signed(value, currency) : decimal(value, currency)) + unit + suffix;
    return node;
  }
  function renderDrawdown(section, drawdown) {
    add(section, 'h3', 'Portfolio drawdown');
    if (!drawdown) {
      add(section, 'p', 'No eligible cash-flow-adjusted interval in the selected dates.');
      return;
    }
    const list = add(section, 'dl');
    add(list, 'dt', 'Drawdown at latest eligible capture');
    riskValue(list, 'dd', drawdown.current_pct, {unit:'%', direction:'loss'});
    add(list, 'dt', 'Worst drawdown in this stretch');
    riskValue(list, 'dd', drawdown.worst_pct, {unit:'%', direction:'loss'});
    add(section, 'p', `Flow-adjusted stretch · ${when(drawdown.start_at)} to ${when(drawdown.as_of)} · ${drawdown.intervals} eligible intervals. Latest running peak captured ${when(drawdown.current_peak_at)}.`);
    if (drawdown.worst_peak_at && drawdown.worst_trough_at) {
      add(section, 'p', `Worst decline · peak ${when(drawdown.worst_peak_at)} · trough ${when(drawdown.worst_trough_at)}.`);
    }
    if (drawdown.later_unavailable_intervals > 0) {
      add(section, 'p', 'The selected range extends beyond the last eligible capture.');
    }
  }
  const riskMeasures = [
    ['volatility','Annualised volatility','%'],['sharpe','Sharpe ratio',''],['sortino','Sortino ratio',''],
    ['var95','One-session VaR · 95%','%'],['es95','Expected shortfall · 95%','%'],
    ['var99','One-session VaR · 99%','%'],['es99','Expected shortfall · 99%','%'],
    ['beta','Beta vs VUAG',''],['jensen_alpha','Annualised log alpha vs VUAG','%'],
    ['r_squared','R² vs VUAG',''],['correlation','Correlation with VUAG',''],
    ['tracking_error','Annualised tracking error vs VUAG','%'],
  ];
  const riskReasons = {
    need_portfolio:'Needs more approved portfolio returns',
    need_rate:'Needs more portfolio returns with dated Bank Rate',
    need_regression:'Needs more aligned portfolio and VUAG returns with dated Bank Rate',
    need_vuag:'Needs more aligned portfolio and VUAG returns',
    need_tail:'Fewer than two tail observations',
    undefined:'Undefined for this sample',
  };
  function renderSessionPerformance(section, performance) {
    add(section, 'h3', 'Approved session performance');
    if (!performance) {
      add(section, 'p', 'Needs reviewed GBP session valuations and verified timing. The History tab shows the available broker observations.');
      return;
    }
    add(section, 'p', 'Modified Dietz adjusts for the amount and timing of external funding. The figures use the latest uninterrupted eligible stretch inside the selected dates.');
    const summaries = exposureTable(section, ['Series', 'UTC dates', 'Sessions', 'ISA', 'VUAG', 'Difference'], 'Approved performance');
    for (const [label, stretch] of [['ISA', performance.latest_portfolio], ['Matched ISA and VUAG', performance.latest_matched]]) {
      const row = add(summaries, 'tr');
      add(row, 'td', label);
      add(row, 'td', stretch ? periodRange(stretch) : 'Unavailable');
      add(row, 'td', String(stretch?.sessions ?? 0));
      riskValue(row, 'td', stretch?.portfolio_pct, {unit:'%', direction:true});
      riskValue(row, 'td', stretch?.vuag_pct, {unit:'%', direction:true});
      riskValue(row, 'td', stretch?.spread_pp, {unit:' pp', direction:'signed'});
    }
    if (!performance.rows.length) return;
    const details = add(section, 'details');
    add(details, 'summary', `Session evidence · ${performance.rows.length} intervals`);
    const rows = exposureTable(details, ['Reviewed cutoffs (London)', 'External GBP funding', 'ISA', 'VUAG', 'VUAG closes (London)'], 'Reviewed session evidence');
    const reasons = {
      missing_session_valuation:'Missing approved valuation',
      funding_coverage_unverified:'Funding history coverage unverified',
      funding_valuation_order_unknown:'Funding and valuation order ambiguous',
      unclassified_or_unsupported_funding:'Unsupported funding event',
    };
    for (const item of performance.rows) {
      const row = add(rows, 'tr');
      add(row, 'td', `${when(item.start_at)} → ${when(item.end_at)}`);
      add(row, 'td', item.net_external_flow_gbp == null ? 'Unavailable'
        : `${decimal(item.net_external_flow_gbp, 'GBP')} · ${item.external_flow_count} ${item.external_flow_count === 1 ? 'event' : 'events'}`);
      outcome(row, 'td', item.reason ? reasons[item.reason] ?? 'Return unavailable' : percent(item.portfolio_pct), item.reason ? null : item.portfolio_pct);
      outcome(row, 'td', percent(item.vuag_pct), item.vuag_pct);
      add(row, 'td', item.vuag_start_at && item.vuag_end_at
        ? `${when(item.vuag_start_at)} → ${when(item.vuag_end_at)}` : 'Unavailable');
    }
  }

  function renderHoldingCorrelation(section, report) {
    add(section, 'h3', 'Holding correlation');
    if (!report || report.state === 'awaiting_approved_holding_series') {
      add(section, 'p', 'Needs approved GBP total-return marks for the held listings.');
      return;
    }
    const coverage = add(section, 'p', `Holdings as of ${when(report.holdings_as_of)} · ${report.included_holdings} of ${report.universe_holdings} holdings · `);
    riskValue(coverage, 'span', report.included_weight_pct, {unit:'%'});
    add(coverage, 'span', ' of ISA value included out of ');
    riskValue(coverage, 'span', report.universe_weight_pct, {unit:'%'});
    add(coverage, 'span', ' submitted, excluding cash.');
    add(section, 'p', `${report.n} common return intervals${report.start_date ? ` · ${periodRange(report)} UTC` : ''} · minimum ${report.minimum_daily}. Pearson correlation uses the same GBP log-return dates for every pair.`);
    if (report.state === 'available') {
      const rows = exposureTable(section, ['Holding pair', 'Correlation'], 'Highest holding correlations');
      for (const pair of report.pairs) {
        const row = add(rows, 'tr');
        add(row, 'td', `${pair.first} and ${pair.second}`);
        riskValue(row, 'td', pair.correlation);
      }
      add(section, 'p', `Showing the ${report.pairs.length} highest correlations of ${report.pair_count} pairs.`);
    } else add(section, 'p', report.state === 'needs_two_holdings'
      ? 'At least two holdings need sufficient, variable returns.'
      : 'The eligible holdings have too few shared return dates.');
    if (report.excluded.length) {
      const detail = add(section, 'details');
      add(detail, 'summary', `Excluded holdings · ${report.excluded.length}`);
      const rows = exposureTable(detail, ['Holding', 'ISA weight', 'Returns', 'Reason'], 'Holding correlation exclusions');
      for (const item of report.excluded) {
        const row = add(rows, 'tr');
        add(row, 'td', item.ticker);
        riskValue(row, 'td', item.weight_pct, {unit:'%'});
        add(row, 'td', String(item.n));
        add(row, 'td', item.reason === 'insufficient_returns' ? 'Insufficient returns'
          : item.reason === 'constant_on_common_sample' ? 'Constant on common dates' : 'Constant returns');
      }
    }
  }

  function renderCutoffCollection(section, report, returns) {
    if (!report) return;
    add(section, 'h3', 'Fixed-cutoff broker collection');
    if (report.state === 'unavailable') {
      add(section, 'p', 'Broker observations could not be loaded.');
      return;
    }
    add(section, 'p', 'Trading 212 reported ISA values captured from 22:00 UTC. Returns use adjacent captures and completed funding history. Net funding shows deposits minus withdrawals. Interest stays in the return. Quote timing remains unknown.');
    if (returns?.approval_state === 'awaiting_review') {
      add(section, 'p', 'Automatic returns remain provisional pending valuation-basis review.');
    } else if (returns?.approval_state === 'invalid_policy') {
      add(section, 'p', 'The supplied approval policy could not be verified.');
    } else if (returns?.state === 'unavailable') {
      add(section, 'p', 'Automatic returns could not be calculated.');
    }
    const latest = returns?.latest;
    if (latest) {
      const stretch = add(section, 'p', `Latest uninterrupted stretch · ${periodRange(latest)} UTC · `);
      riskValue(stretch, 'span', latest.portfolio_pct, {unit:'%', direction:true});
      add(stretch, 'span', ` · ${latest.sessions} returns.`);
    }
    if (report.calendar_reviewed_through) {
      add(section, 'p', `London session calendar reviewed through ${formatDay(report.calendar_reviewed_through)}.`);
    }
    if (!report.observations.length) {
      add(section, 'p', 'No scheduled broker captures in the selected dates.');
      return;
    }
    if (report.older_dates) add(section, 'p', `Showing the latest ${report.observations.length} scheduled dates. Narrow the dates to inspect older captures.`);
    const rows = exposureTable(section, ['Target (London)', 'Actual capture (London)', 'Reported ISA value', 'Status', 'Funding coverage', 'Net external funding', 'ISA return'], 'Fixed-cutoff broker observations');
    const intervals = new Map((returns?.intervals ?? []).map(interval => [interval.end_date, interval]));
    const reasons = {
      missing_cutoff_observation: 'Missing scheduled capture',
      funding_coverage_unverified: 'Funding unverified',
      funding_valuation_order_unknown: 'Ambiguous funding at capture',
      unclassified_or_unsupported_funding: 'Unsupported funding event',
      calendar_unreviewed: 'Calendar unreviewed',
    };
    const states = {observed:'Provisional observation', pending:'Scheduled', missing:'Missed window', unavailable:'Evidence unavailable'};
    const funding = {covered:'Completed history covers interval', unverified:'Unverified', no_previous_observation:'No preceding capture'};
    for (const item of report.observations) {
      const row = add(rows, 'tr');
      timeCell(row, item.target_at);
      timeCell(row, item.captured_at, '—');
      riskValue(row, 'td', item.total_value_gbp, {currency:'GBP'});
      add(row, 'td', states[item.status]);
      add(row, 'td', funding[item.funding_coverage] || '—');
      const interval = intervals.get(item.date);
      const net = interval?.net_external_flow_gbp;
      const count = interval?.external_flow_count;
      riskValue(row, 'td', net, {currency:'GBP', direction:'signed', fallback:'—',
        suffix:` · ${count} ${count === 1 ? 'flow' : 'flows'}`});
      riskValue(row, 'td', interval?.return_pct, {unit:'%', direction:true,
        suffix:` · ${interval?.approved ? 'Approved' : 'Provisional'}`,
        fallback:interval ? reasons[interval.reason] ?? 'Unavailable' : '—'});
    }
    if (returns?.approved_risk) {
      const risk = returns.approved_risk;
      add(section, 'h4', 'Risk from approved fixed-cutoff returns');
      add(section, 'p', `${risk.daily_coverage.portfolio} eligible returns · ${risk.daily_coverage.shortfall} more needed for the minimum.`);
      renderRiskMeasures(section, risk.measures, 'Fixed-cutoff risk metrics', false);
    }
  }

  function renderRiskMetrics(section, metrics) {
    if (!metrics) return;
    add(section, 'h3', 'Observed losses');
    const observed = metrics.observed;
    const list = add(section, 'dl');
    add(list, 'dt', 'Eligible return intervals');
    add(list, 'dd', `${observed.eligible} of ${observed.requested}`);
    add(list, 'dt', 'Intervals with a loss');
    add(list, 'dd', observed.eligible ? `${observed.loss_intervals} of ${observed.eligible}` : 'Unavailable');
    add(list, 'dt', 'Worst observed interval return');
    riskValue(list, 'dd', observed.worst?.return_pct, {unit:'%', direction:true,
      fallback:observed.eligible ? 'No loss' : 'Unavailable'});
    if (observed.worst) {
      add(section, 'p', `Worst interval · ${when(observed.worst.start_at)} to ${when(observed.worst.end_at)}.`);
    }

    renderSessionPerformance(section, metrics.session_performance);
    renderCutoffCollection(section, metrics.cutoff_pilot, metrics.cutoff_returns);

    add(section, 'h3', 'Volatility, loss estimates and benchmark risk');
    if (metrics.daily_state === 'approved_series') {
      add(section, 'p', metrics.daily_start
        ? `Approved daily data · ${metrics.daily_start} to ${metrics.daily_end} · ${metrics.source}.`
        : `Approved series · ${metrics.source} · No eligible daily periods in the selected dates.`);
    } else {
      add(section, 'p', metrics.daily_state === 'invalid_series'
        ? 'The supplied daily risk series did not pass validation.'
        : 'These estimates need approved daily GBP returns. Saved Trading 212 marks may span different lengths of time.');
    }
    const coverage = metrics.daily_coverage;
    if (coverage) add(section, 'p', `Selected dates · ${observed.valuation_dates} saved valuation dates · ${coverage.portfolio} approved portfolio sessions · ${coverage.vuag} matched VUAG · ${coverage.with_rate} with a risk-free rate. ${coverage.shortfall} more approved portfolio sessions needed for the minimum.`);
    const bank = metrics.bank_rate;
    if (bank) {
      const note = add(section, 'p', `Bank Rate history verified for period openings from ${formatDay(bank.start_date)} through ${formatDay(bank.verified_through)}. `);
      const link = add(note, 'a', bank.source);
      link.href = bank.url;
    }
    add(section, 'p', `Minimum: ${metrics.minimum_daily} eligible sessions per estimate. VaR is a one-session loss cutoff. Expected shortfall averages losses at or beyond it. Fewer than five tail observations indicates thin coverage.`);
    renderRiskMeasures(section, metrics.measures, 'Daily risk metrics', true);
    renderHoldingCorrelation(section, metrics.holding_correlation);
  }
  const benchmarkRiskKeys = new Set(['beta','jensen_alpha','r_squared','correlation','tracking_error']);
  function renderRiskMeasures(section, values, label, benchmark) {
    const rows = exposureTable(section, ['Measure','Estimate','Sessions','Coverage'], label);
    const measures = new Map(values.map(metric => [metric.key, metric]));
    for (const [key, label, unit] of riskMeasures) {
      if (!benchmark && benchmarkRiskKeys.has(key)) continue;
      const metric = measures.get(key);
      if (!metric) continue;
      const row = add(rows,'tr');
      add(row,'td',label);
      const cell = riskValue(row, 'td', metric.value, {unit, direction:key === 'jensen_alpha'});
      if (metric.value_gbp != null) {
        add(cell, 'span', ' · ');
        riskValue(cell, 'span', metric.value_gbp, {currency:'GBP'});
      }
      add(row,'td',String(metric.n));
      const tail = metric.tail_n == null ? '' : `${metric.tail_n} tail observations${metric.tail_n < 5 ? ' · thin coverage' : ''}`;
      add(row,'td',[riskReasons[metric.reason],tail].filter(Boolean).join(' · ') || '—');
    }
  }
  function renderRiskExposure(data) {
    const section = el('risk-exposures');
    section.replaceChildren();
    add(section, 'h3', 'Current concentration');
    const report = data?.exposures;
    if (!report?.concentration) {
      add(section, 'p', 'Concentration needs an approved holdings snapshot.');
      return;
    }
    add(section, 'p', `Latest saved holdings · ${when(report.positions_as_of)}. These weights are independent of the historical date filter.`);
    const list = add(section,'dl');
    for (const measure of report.concentration) {
      const ticker = measure.top === 1 && measure.portfolio_pct != null ? report.holdings?.[0]?.ticker : null;
      const title = measure.top === 1 ? 'Largest position' : `Top ${measure.top} positions`;
      const holding = ticker ? data.positions?.find(position => position.ticker === ticker) : null;
      add(list,'dt',title + (ticker ? ` · ${holding?.name || ticker}` : '') + ' · % of portfolio');
      riskValue(list, 'dd', measure.portfolio_pct, {unit:'%'});
    }
    for (const [label, value] of [
      ['Holdings HHI · securities only',report.holdings_hhi], ['Effective number of holdings',report.effective_holdings],
    ]) {
      add(list,'dt',label);
      riskValue(list, 'dd', value);
    }
    add(list,'dt','Available cash · % of portfolio');
    riskValue(list, 'dd', report.cash_component_pct?.availableToTrade, {unit:'%'});
    if (report.missing_values) add(section,'p',`${report.missing_values} holdings lack usable GBP values.`);
    const link = add(section, 'button', 'View sector, country and currency exposures');
    link.type = 'button';
    link.className = 'holding-link';
    link.addEventListener('click', () => selectTab('exposures-tab'));
  }
  async function loadRisk(start, end) {
    riskRequest?.abort();
    const request = new AbortController();
    riskRequest = request;
    const query = start && end ? `?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}` : '';
    const status = el('risk-status');
    status.textContent = 'Loading drawdown…';
    el('risk-apply').disabled = true;
    try {
      const response = await fetch('/api/v1/portfolio/risk' + query, {credentials:'same-origin', cache:'no-store', redirect:'error', signal:request.signal});
      if (riskRequest !== request) return;
      if ([401,403].includes(response.status)) { clear(); window.dispatchEvent(new Event('meridian-session-ended')); return; }
      if (response.status === 400) {
        status.textContent = 'Choose a start date before the end date within the available UTC dates.';
        return;
      }
      if (!response.ok) throw new Error('unavailable');
      const data = await response.json();
      if (riskRequest !== request) return;
      if (data.performance_state !== 'available') throw new Error('unavailable');
      for (const [id, key] of [['risk-start','start'],['risk-end','end']]) {
        const input = el(id);
        input.min = data.earliest_date;
        input.max = data.latest_date;
        input.value = data.range[key];
      }
      status.textContent = `Selected dates · ${formatDay(data.range.start)} to ${formatDay(data.range.end)} UTC.`;
      const results = el('risk-results');
      results.replaceChildren();
      renderDrawdown(results, data.drawdown);
      renderRiskMetrics(results, data.metrics);
      riskLoaded = true;
    } catch {
      if (riskRequest === request) status.textContent = riskLoaded
        ? 'Drawdown could not be updated. Showing the last loaded range below.'
        : 'Drawdown is temporarily unavailable. Use Reset to 90 days to retry.';
    } finally {
      if (riskRequest === request) {
        riskRequest = null;
        el('risk-apply').disabled = false;
      }
    }
  }
  function renderPerformance(data) {
    const section = el('history-performance');
    section.replaceChildren();
    add(section, 'h2', 'Cash-flow-adjusted performance');
    const report = data.performance;
    if (!report) {
      add(section, 'p', 'Funding and adjusted performance are temporarily unavailable. Reload History to try again.');
      return;
    }
    add(section, 'p', 'Modified Dietz approximation using saved Trading 212 account values and timed external flows. A covered Friday-to-Monday interval spans the weekend as one return. Retained dividends and interest stay in account performance.');
    const stretch = report.longest_valuation;
    add(section, 'p', stretch
      ? `Longest uninterrupted valuation stretch · ${periodRange(stretch)} UTC · ${stretch.days} saved days.`
      : 'No uninterrupted valuation stretch is available.');
    const coverage = report.funding_coverage;
    add(section, 'p', coverage
      ? `Trading 212 funding evidence · ${when(coverage.start_at)} to ${when(coverage.end_at)}. History traversal finished ${when(coverage.completed_at)}.`
      : 'A completed funding history with a usable coverage window is unavailable.');
    const results = exposureTable(section, ['Period', 'UTC dates', 'Eligible intervals', 'Adjusted return or reason'], 'Adjusted performance');
    for (const [label, item] of [
      ['Latest eligible interval', report.latest_eligible], ['Longest eligible stretch', report.longest_eligible],
      ['Month to date', report.month_to_date], ['Year to date', report.year_to_date],
    ]) {
      const row = add(results, 'tr');
      add(row, 'td', label);
      add(row, 'td', item ? periodRange(item) : '—');
      add(row, 'td', item ? String(item.intervals ?? 1) : '—');
      outcome(row, 'td', adjustedReturn(item), item?.return_pct);
    }
    renderBenchmark(section, report.benchmark);
    const funding = add(section, 'details');
    funding.id = 'history-funding';
    add(funding, 'summary', `Funding transactions · ${report.funding.length} in this window`);
    if (!report.funding.length) add(funding, 'p', 'The available history showed no funding movements in this window.');
    if (report.funding.length) {
      const events = exposureTable(funding, ['Transaction', 'Reported amount', 'Event time (London)', 'Funding treatment'], 'Funding evidence');
      const dateRows = new Set();
      for (const event of report.funding) {
        const row = add(events, 'tr');
        const day = event.at.slice(0, 10);
        if (!dateRows.has(day)) row.id = 'history-funding-' + day;
        dateRows.add(day);
        const transaction = add(add(row, 'td'), 'details');
        add(transaction, 'summary', fundingLabel(event));
        add(transaction, 'small', 'Trading 212 reference ' + event.reference);
        add(transaction, 'small', 'Provider type ' + event.kind);
        add(row, 'td', decimal(event.amount, event.currency));
        timeCell(row, event.at);
        add(row, 'td', event.signed_gbp ? 'External funding' : 'Review required');
      }
    }
    const intervals = add(section, 'details');
    const eligible = report.intervals.filter(item => item.return_pct != null).length;
    add(intervals, 'summary', `Observed return intervals · ${eligible} of ${report.intervals.length} eligible`);
    const checks = exposureTable(intervals, ['UTC dates', 'Account captures (London)', 'External flows', 'Net funding', 'Adjusted return or reason'], 'Observed return eligibility');
    for (const item of [...report.intervals].reverse()) {
      const row = add(checks, 'tr');
      add(row, 'td', periodRange(item));
      add(row, 'td', [item.start_at, item.end_at].map(time => time ? when(time) : '—').join(' to '));
      add(row, 'td', item.external_flow_count == null ? '—' : String(item.external_flow_count));
      add(row, 'td', item.net_external_flow == null ? '—' : decimal(item.net_external_flow, 'GBP'));
      outcome(row, 'td', adjustedReturn(item), item?.return_pct);
    }
  }
  const overviewNumber = new Intl.NumberFormat('en-GB', {minimumFractionDigits:2, maximumFractionDigits:2});
  const overviewPct = value => value == null ? 'Unavailable' : overviewNumber.format(Number(value)) + '%';
  const overviewDifference = new Intl.NumberFormat('en-GB', {minimumFractionDigits:2, maximumFractionDigits:2, signDisplay:'exceptZero'});
  function renderOverviewChart() {
    const caption = el('overview-history-caption');
    const canvas = el('overview-chart');
    const points = history?.days.slice(-overviewRange) ?? [];
    const observed = points.filter(point => point.status === 'observed');
    canvas.hidden = !observed.length;
    if (!observed.length) {
      caption.textContent = history ? 'No usable snapshots in this range.' : 'Waiting for saved history.';
      return;
    }
    caption.textContent = `${observed.length} of ${points.length} UTC days observed · includes funding`;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;
    const { values, min, max } = chartValues(observed);
    const left = 124, right = canvas.width - 22, top = 22, bottom = canvas.height - 29;
    const x = index => left + (right - left) * index / (points.length - 1);
    const y = value => min === max ? (top + bottom) / 2
      : bottom - Number((value - min) * 10000n / (max - min)) * (bottom - top) / 10000;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.font = '13px system-ui';
    ctx.textAlign = 'right';
    ctx.fillStyle = '#a1b0c1';
    ctx.strokeStyle = '#354253';
    ctx.setLineDash([4, 4]);
    for (const value of min === max ? [min] : [min, max]) {
      ctx.fillText(historyAmount(observed[values.indexOf(value)]), left - 9, y(value) + 4, left - 23);
      ctx.beginPath(); ctx.moveTo(left, y(value)); ctx.lineTo(right, y(value)); ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.textAlign = 'center';
    for (const index of [0, Math.floor((points.length - 1) / 2), points.length - 1]) {
      ctx.fillText(formatDay(points[index].date, true), x(index), bottom + 21);
    }
    let valueIndex = 0;
    const stretches = [];
    let stretch = [];
    for (const [index, point] of points.entries()) {
      if (point.status === 'observed') {
        stretch.push([x(index), y(values[valueIndex++])]);
      } else if (stretch.length) {
        stretches.push(stretch);
        stretch = [];
      }
    }
    if (stretch.length) stretches.push(stretch);
    const fill = ctx.createLinearGradient(0, top, 0, bottom);
    fill.addColorStop(0, '#81d6bf38');
    fill.addColorStop(1, '#81d6bf00');
    for (const line of stretches) {
      if (line.length === 1) {
        ctx.fillStyle = '#81d6bf';
        ctx.beginPath(); ctx.arc(...line[0], 3, 0, 2 * Math.PI); ctx.fill();
        continue;
      }
      ctx.beginPath();
      ctx.moveTo(...line[0]);
      for (const point of line.slice(1)) ctx.lineTo(...point);
      ctx.strokeStyle = '#81d6bf';
      ctx.lineWidth = 2.4;
      ctx.stroke();
      ctx.lineTo(line.at(-1)[0], bottom);
      ctx.lineTo(line[0][0], bottom);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    }
  }
  function renderOverviewAllocation(data) {
    const report = data?.exposures;
    const ring = el('overview-allocation-ring');
    const legend = el('overview-allocation-legend');
    const status = el('overview-allocation-status');
    legend.replaceChildren();
    ring.hidden = true;
    status.textContent = data ? 'No usable sector allocation in this snapshot.' : 'Waiting for a saved exposure calculation.';
    const allocation = report?.sectors;
    const buckets = (allocation?.buckets ?? []).filter(row => row.value != null && compare(row.value, '0') > 0);
    if (!buckets.length || allocation.observed?.value == null) return;
    const classified = buckets.filter(row => row.label != null);
    const visible = classified.length === 4 ? 4 : 3;
    const groups = classified.slice(0, visible).map((row, colour) => ({
      name: row.label, label: decimal(row.value, data.currency), weight: Number(row.value), colour,
    }));
    const other = classified.slice(visible);
    if (other.length) {
      groups.push({ name: 'Other categories', label: `${other.length} more`,
        weight: other.reduce((sum, row) => sum + Number(row.value), 0), colour: 3 });
    }
    const unclassified = buckets.find(row => row.label == null);
    if (unclassified) {
      groups.push({ name: 'Unclassified', label: decimal(unclassified.value, data.currency),
        weight: Number(unclassified.value), colour: 4 });
    }
    const total = groups.reduce((sum, row) => sum + row.weight, 0);
    if (!Number.isFinite(total) || total <= 0) return;
    status.textContent = report.missing_values ? `${report.missing_values} holdings without a usable GBP mark.` : '';
    el('overview-marked-value').textContent = decimal(allocation.observed.value, data.currency);
    const list = add(legend, 'dl');
    for (const group of groups) {
      const row = add(list, 'div');
      const label = add(row, 'dt');
      add(label, 'i').setAttribute('data-colour', String(group.colour));
      add(label, 'span', group.name);
      add(row, 'dd', group.label);
    }
    ring.hidden = false;
    drawExposureRing(el('overview-allocation'), groups, total);
  }

  const exposureColours = ['#78cbd0', '#a8a1ec', '#e7bd7a', '#647993', '#9babbc', '#7bbc9d', '#d391a6', '#83a4ed'];

  function drawExposureRing(canvas, groups, total) {
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;
    const centre = canvas.width / 2;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineWidth = 13;
    let position = -Math.PI / 2;
    for (const group of groups) {
      if (group.weight <= 0) continue;
      const size = 2 * Math.PI * group.weight / total;
      const gap = groups.length === 1 ? 0 : Math.min(size / 5, .026);
      ctx.beginPath();
      ctx.strokeStyle = exposureColours[group.colour];
      ctx.arc(centre, centre, centre - 18, position + gap, position + size - gap);
      ctx.stroke();
      position += size;
    }
  }
  function renderOverviewHoldings(data) {
    const section = el('overview-top-holdings');
    section.replaceChildren();
    const ranked = data?.exposures?.holdings?.filter(row => row.value != null).slice(0, 5) ?? [];
    if (!ranked.length) {
      add(section, 'p', data ? 'No saved GBP holding ranking is available.' : 'Waiting for a saved holdings ranking.');
      return;
    }
    const names = new Map(data.positions.map(row => [row.ticker, row.name || row.ticker]));
    const body = exposureTable(section, ['Holding', 'Reported value', '% of ISA'], 'Top five holdings');
    for (const position of ranked) {
      const row = add(body, 'tr');
      const cell = add(row, 'td');
      const label = names.get(position.ticker) || position.ticker;
      holdingLink(cell, label, {kind:'ticker', key:position.ticker, label});
      add(cell, 'small', position.ticker);
      add(row, 'td', decimal(position.value, data.currency));
      add(row, 'td', percent(position.portfolio_pct));
    }
  }
  function renderOverview() {
    const report = history?.performance;
    const matched = report?.benchmark?.latest_stretch;
    const latestCapture = history?.days.slice().reverse().find(day => day.status === 'observed')?.captured_at;
    const fundingEnd = report?.funding_coverage?.end_at;
    const fundingBehind = fundingEnd && latestCapture && Date.parse(fundingEnd) < Date.parse(latestCapture);
    const comparison = el('overview-comparison');
    const period = el('overview-comparison-period');
    comparison.replaceChildren();
    period.replaceChildren();
    comparison.textContent = matched ? '' : 'Unavailable';
    period.textContent = matched ? `${periodRange(matched)} UTC · ` : 'Needs a matched portfolio and VUAG interval.';
    if (matched) {
      outcome(comparison, 'span', overviewPct(matched.portfolio_pct), matched.portfolio_pct);
      add(comparison, 'span', ' vs ');
      outcome(comparison, 'span', overviewPct(matched.benchmark_pct), matched.benchmark_pct);
      outcome(period, 'span', `${overviewDifference.format(Number(matched.difference_pp))} pp`, matched.difference_pp);
      add(period, 'span', ` · ${matched.intervals} matched intervals · provisional`);
      if (matched.end_at) add(period, 'span', ` · through ${when(matched.end_at)}`);
      if (fundingBehind) add(period, 'span', ' · newer capture awaiting funding evidence');
    }
    const drawdown = report?.drawdown;
    const drawdownValue = el('overview-drawdown');
    drawdownValue.textContent = overviewPct(drawdown?.current_pct);
    setOutcomeTone(drawdownValue, drawdown?.current_pct, true);
    const riskPeriod = el('overview-risk-period');
    riskPeriod.replaceChildren();
    riskPeriod.textContent = drawdown ? 'Worst ' : 'Needs an eligible cash-flow-adjusted interval.';
    if (drawdown) {
      outcome(riskPeriod, 'span', overviewPct(drawdown.worst_pct), drawdown.worst_pct, true);
      add(riskPeriod, 'span', ` · eligible through ${when(drawdown.as_of)}`);
      if (fundingBehind) add(riskPeriod, 'span', ' · newer capture awaiting funding evidence');
      else if (drawdown.later_unavailable_intervals) {
        add(riskPeriod, 'span', ` · ${drawdown.later_unavailable_intervals} newer intervals unavailable`);
      }
    }
    try {
      renderOverviewChart();
    } catch {
      el('overview-chart').hidden = true;
      el('overview-history-caption').textContent = 'The saved value chart could not be drawn.';
    }
  }
  function renderOverviewSnapshot(data) {
    renderOverviewAllocation(data);
    renderOverviewHoldings(data);
    el('overview-holding-count').textContent = `${data.positions.length} reported holdings`;
    el('overview-account-time').textContent = `Captured ${when(data.account_retrieval.retrieval_completed_at)}`;
    const exposure = data.exposures;
    const top = exposure?.concentration?.find(row => row.top === 5);
    el('overview-concentration').textContent = overviewPct(top?.portfolio_pct);
    el('overview-exposure-time').textContent = top?.portfolio_pct != null && exposure?.positions_as_of
      ? `% of ISA value · holdings captured ${when(exposure.positions_as_of)}`
      : 'Needs a complete approved holdings snapshot.';
  }
  function renderHistory(data) {
    history = data;
    setChangesDates();
    renderOverview();
    fundingDays.clear();
    for (const event of data.performance?.funding || []) {
      const day = event.at.slice(0, 10);
      fundingDays.set(day, (fundingDays.get(day) || 0) + 1);
    }
    el('history-funding-note').hidden = fundingDays.size === 0;
    renderPerformance(data);
    const body = document.createDocumentFragment();
    let observed = 0, missing = 0, unavailable = 0;
    for (const point of [...data.days].reverse()) {
      const row = add(body, 'tr');
      add(row, 'th', formatDay(point.date) + (point.date === data.end_date ? ' (today so far)' : '')).setAttribute('scope', 'row');
      if (point.status === 'observed') {
        observed++;
        add(row, 'td', historyAmount(point));
        timeCell(row, point.captured_at);
        timeCell(row, point.observed_at);
      } else {
        if (point.status === 'missing') missing++; else unavailable++;
        add(row, 'td', historyLabel(point)).setAttribute('colspan', '3');
      }
    }
    el('history-body').replaceChildren(body);
    el('history-results').hidden = false;
    el('history-status').textContent = `${periodRange(data)} UTC · ${observed} of ${data.days.length} days observed · ${missing} missing${unavailable ? ' · ' + unavailable + ' unavailable' : ''}. Read at ${when(data.as_of)}.`;
    const latest = data.days.map(point => point.status).lastIndexOf('observed');
    inspectDay(latest === -1 ? data.days.length - 1 : latest);
  }
  function pauseHistoryRetry() {
    clearTimeout(historyRetry);
    historyRetry = null;
  }

  function resumeHistory() {
    if (!active || document.hidden || historyRequest || historyRetry !== null ||
        historyFailures > HISTORY_RETRY_DELAYS.length) return;
    const delay = nextHistoryRead - Date.now();
    if (history && !historyFailures) {
      if (delay <= 0 && (activeTab === 'axis-tab' || activeTab === 'history-tab')) void loadHistory();
      return;
    }
    if (delay > 0) {
      historyRetry = setTimeout(() => {
        historyRetry = null;
        resumeHistory();
      }, delay);
    } else void loadHistory();
  }

  function historyUnavailable(retryable) {
    historyFailures = retryable ? historyFailures + 1 : HISTORY_RETRY_DELAYS.length + 1;
    const delay = HISTORY_RETRY_DELAYS[historyFailures - 1];
    const retrying = delay !== undefined && active;
    nextHistoryRead = retrying ? Date.now() + delay : 0;
    const message = retrying ? 'Performance is temporarily unavailable. Retrying…'
      : 'Saved performance could not be loaded. Use Reload history to try again.';
    if (!history?.performance) {
      el('overview-comparison-period').textContent = message;
      el('overview-risk-period').textContent = message;
    }
    el('history-status').textContent = history
      ? `Reload failed. Showing the previously loaded observations.${retrying ? ' Retrying performance…' : ''}`
      : message;
  }

  async function loadHistory() {
    if (historyRequest) return;
    pauseHistoryRetry();
    const request = new AbortController();
    historyRequest = request;
    el('reload-history').disabled = true;
    el('history-status').textContent = 'Loading saved daily values…';
    try {
      const response = await fetch('/api/v1/portfolio/history', {credentials:'same-origin', cache:'no-store', redirect:'error', signal:request.signal});
      if (historyRequest !== request) return;
      if ([401,403].includes(response.status)) { clear(); window.dispatchEvent(new Event('meridian-session-ended')); return; }
      if (!response.ok) {
        historyUnavailable(response.status >= 500 || [408,429].includes(response.status));
        return;
      }
      const data = await response.json();
      if (historyRequest !== request) return;
      if (data.source !== 'trading212' || data.basis !== 'broker_reported' || data.currency !== 'GBP' || data.days?.length !== 90) throw new Error('invalid');
      if (!data.performance && HISTORY_TEMPORARY_STATES.has(data.performance_state)) {
        if (!history?.performance) renderHistory(data);
        historyUnavailable(true);
        return;
      }
      historyFailures = 0;
      nextHistoryRead = Date.now() + HISTORY_REFRESH_INTERVAL;
      renderHistory(data);
    } catch {
      if (historyRequest === request) historyUnavailable(true);
    } finally {
      if (historyRequest === request) {
        historyRequest = null;
        el('reload-history').disabled = false;
        resumeHistory();
      }
    }
  }
  function showHoldings(scope) {
    el('holding-search').value = '';
    selectTab('holdings-tab', { scope });
    (scope ? el('holding-scope') : el('holding-search')).focus?.();
  }
  function goBack() {
    if (activeTab === 'holdings-tab' && holdingScope) {
      showHoldings(null);
      return;
    }
    const previousTab = tabTrail.pop();
    if (previousTab) {
      selectTab(previousTab, { remember: false });
      el('workspace-path').focus?.();
    }
  }
  function holdingLink(parent, label, scope) {
    const button = add(parent, 'button', label);
    button.type = 'button';
    button.className = 'holding-link';
    button.addEventListener('click', () => showHoldings(scope));
    return button;
  }
  function percent(value) {
    return value == null ? 'Unavailable' : `${decimal(value)}%`;
  }
  function exposureTable(parent, columns, label) {
    const scroll = add(parent, 'div');
    scroll.className = 'table-scroll mobile-records';
    scroll.tabIndex = 0;
    scroll.setAttribute('aria-label', label);
    const table = add(scroll, 'table');
    table.setAttribute('role', 'table');
    const head = add(table, 'thead');
    head.setAttribute('role', 'rowgroup');
    const header = add(head, 'tr');
    header.setAttribute('role', 'row');
    for (const title of columns) {
      const cell = add(header, 'th', title);
      cell.scope = 'col';
      cell.setAttribute('role', 'columnheader');
    }
    const body = add(table, 'tbody');
    body.setAttribute('role', 'rowgroup');
    tableColumns.set(body, columns);
    return body;
  }
  function setChangesDates() {
    const start = el('changes-start'), end = el('changes-end');
    start.max = end.max = new Date().toISOString().slice(0, 10);
    if (start.value || end.value) return;
    const recent = latestChangesDates();
    if (recent.length === 2) {
      start.value = recent[0].date;
      end.value = recent[1].date;
    }
  }
  function latestChangesDates() {
    return (history?.days ?? []).filter(day => day.status === 'observed').slice(-2);
  }
  const signed = (value, currency) => value != null && compare(value, '0') > 0
    ? '+' + decimal(value, currency) : decimal(value, currency);

  function linkChangeEvidence(link, target) {
    link.href = '#' + target.evidence.id;
    link.addEventListener('click', () => {
      target.evidence.open = true;
      target.summary.focus?.();
    });
  }

  function changeChart(parent, {title, caption, rows, empty, currency, unit = '', tone = 'holdings'}) {
    const panel = add(parent, 'section');
    panel.className = `changes-chart changes-chart-${tone}`;
    add(panel, 'h3', title);
    add(panel, 'p', caption);
    if (!rows.length) {
      add(panel, 'p', empty).className = 'changes-chart-empty';
      return;
    }
    const max = Math.max(...rows.map(row => Math.abs(Number(row.value))));
    const axis = add(panel, 'div');
    axis.className = 'changes-chart-axis';
    axis.setAttribute('aria-hidden', 'true');
    const scale = add(axis, 'div');
    add(scale, 'span', tone === 'sectors' ? 'Lower' : 'Loss');
    add(scale, 'span', '0');
    add(scale, 'span', tone === 'sectors' ? 'Higher' : 'Gain');
    const list = add(panel, 'ul');
    for (const {label, value, target} of rows) {
      const item = add(list, 'li');
      const link = add(item, 'a');
      link.className = 'changes-chart-row';
      linkChangeEvidence(link, target);
      const name = add(link, 'span', label);
      name.title = label;
      const track = add(link, 'span');
      track.className = 'changes-chart-track';
      track.setAttribute('aria-hidden', 'true');
      const bar = setOutcomeTone(add(track, 'span'), value);
      bar.style.setProperty('--bar-width', `${Math.abs(Number(value)) / max * 50}%`);
      const amount = outcome(link, 'strong', compactLabel(value, {currency, unit, direction:'signed', fixed:true}), value);
      amount.title = signed(value, currency) + unit;
    }
  }

  function renderChangeCharts(parent, data, holdings, sectors) {
    const positive = [], negative = [];
    let flat = 0, unavailable = 0;
    for (const holding of data.holdings) {
      const value = holding.value_change;
      const direction = compare(value, '0');
      if (value == null) unavailable++;
      else if (!direction) flat++;
      else (direction > 0 ? positive : negative).push({
        label: holding.end.name || holding.start.name || holding.ticker,
        value, target: holdings.get(holding.ticker),
      });
    }
    const summary = add(parent, 'div');
    summary.className = 'changes-summary';
    for (const [label, endpoint] of [['Start ISA value', data.start], ['End ISA value', data.end]]) {
      const card = add(summary, 'article');
      add(card, 'h3', label);
      const value = endpoint.portfolio_denominator;
      const display = value == null ? 'Unavailable' : compactLabel(value, {currency:'GBP', fixed:true});
      add(card, 'strong', display).title = decimal(value, 'GBP');
      add(card, 'small', formatDay(endpoint.date));
    }
    const breadth = add(summary, 'article');
    add(breadth, 'h3', 'Holdings by direction');
    const counts = add(breadth, 'div');
    counts.className = 'changes-breadth';
    outcome(counts, 'strong', `${positive.length} up`, String(positive.length));
    outcome(counts, 'strong', `${negative.length} down`, String(-negative.length));
    add(breadth, 'small', `${flat} unchanged${unavailable ? ` · ${unavailable} unavailable` : ''}`);
    if (positive.length || flat || negative.length) {
      const track = add(breadth, 'div');
      track.className = 'changes-breadth-track';
      track.setAttribute('aria-hidden', 'true');
      for (const [count, direction] of [[positive.length, '1'], [flat, '0'], [negative.length, '-1']]) {
        if (!count) continue;
        const segment = setOutcomeTone(add(track, 'span'), direction);
        segment.style.setProperty('--holding-count', String(count));
      }
    }

    const chartGrid = add(parent, 'div');
    chartGrid.className = 'changes-charts';
    changeChart(chartGrid, {title:'Largest holding moves', caption:'Reported GBP value · up to four per direction',
      rows:[...positive.slice(0, 4), ...negative.slice(-4).reverse()],
      empty:'No non-zero holding changes were available.', currency:'GBP'});
    const sectorMoves = [...sectors.values()]
      .filter(({item}) => item.weight_change_pp != null && compare(item.weight_change_pp, '0'))
      .sort((a, b) => compare(b.item.weight_change_pp.replace('-', ''), a.item.weight_change_pp.replace('-', '')))
      .slice(0, 6)
      .map(({item, ...target}) => ({label:item.label ?? 'Unclassified', value:item.weight_change_pp, target}));
    changeChart(chartGrid, {title:'Largest sector shifts', caption:'Share of the ISA · change in percentage points',
      rows:sectorMoves, tone:'sectors', unit:' pp', empty:data.allocations.some(row => row.dimension === 'sectors' && row.comparable)
        ? 'No non-zero sector weight changes were available.' : 'Both snapshots need comparable sector data.'});
  }

  function renderOffsets(parent, data, links) {
    const report = data.offsets;
    if (!report) return;
    const panel = add(parent, 'section');
    panel.className = 'offsets-panel';
    panel.setAttribute('aria-labelledby', 'offsets-heading');
    const header = add(panel, 'header');
    add(header, 'h3', 'Portfolio offsets').id = 'offsets-heading';
    add(header, 'p', `${when(data.start.positions_captured_at)} → ${when(data.end.positions_captured_at)} · observed GBP movements`);
    const eligible = report.holdings.length + report.unchanged;
    if (!eligible) {
      add(panel, 'p', 'This period has no comparable holdings with unchanged quantities.');
      return;
    }

    const money = value => compactLabel(value, {currency:'GBP', direction:'signed', fixed:true});
    const balance = add(panel, 'div');
    balance.className = 'offsets-balance';
    for (const [label, value] of [['Combined gains', report.gains_gbp], ['Combined losses', report.losses_gbp], ['Net move', report.net_gbp]]) {
      const card = add(balance, 'div');
      add(card, 'small', label);
      outcome(card, 'strong', money(value), value).title = signed(value, 'GBP');
    }
    if (report.loss_offset_pct != null) {
      const meter = add(panel, 'div');
      meter.className = 'offsets-coverage';
      add(meter, 'span', 'Losses offset by gains');
      const ratio = compactLabel(report.loss_offset_pct, {unit:'%'});
      add(meter, 'strong', ratio);
      const track = add(meter, 'progress');
      track.max = 100;
      track.value = Number(report.loss_offset_pct);
      track.setAttribute('aria-label', 'Losses offset by gains');
    }
    add(panel, 'p', `${eligible} comparable holdings · ${report.unchanged} flat · ${report.excluded} excluded. Quantities match at both captures. Observed GBP moves can include FX.`).className = 'offsets-note';

    function lanes(rows, positiveLabel, negativeLabel, drawRow) {
      const grid = add(panel, 'div');
      grid.className = 'offsets-lanes';
      const max = Math.max(1e-128, ...rows.map(row => Math.abs(Number(row.change_gbp))));
      const gains = rows.filter(row => compare(row.change_gbp, '0') > 0);
      const losses = rows.filter(row => compare(row.change_gbp, '0') < 0).reverse();
      for (const [label, tone, side] of [[positiveLabel, 'gain', gains], [negativeLabel, 'loss', losses]]) {
        const lane = add(grid, 'section');
        lane.className = 'offsets-lane';
        lane.setAttribute('data-tone', tone);
        const title = add(lane, 'div');
        title.className = 'offsets-lane-title';
        add(title, 'h4', label);
        add(title, 'span', String(side.length));
        if (!side.length) add(lane, 'p', 'No moves in this direction.');
        function addRows(parent, entries) {
          const list = add(parent, 'ul');
          for (const row of entries) {
            const item = add(list, 'li');
            drawRow(item, row);
            const track = add(item, 'div');
            track.className = 'offsets-bar';
            track.setAttribute('aria-hidden', 'true');
            add(track, 'span').style.setProperty('--offset-width', `${Math.abs(Number(row.change_gbp)) / max * 100}%`);
          }
        }
        if (side.length) addRows(lane, side.slice(0, 6));
        if (side.length > 6) {
          const more = add(lane, 'details');
          add(more, 'summary', `Show ${side.length - 6} more`);
          addRows(more, side.slice(6));
        }
      }
    }
    lanes(report.holdings, 'Holdings up', 'Holdings down', (item, move) => {
      const target = links.get(move.ticker);
      const link = add(item, 'a');
      link.className = 'offsets-row';
      linkChangeEvidence(link, target);
      add(link, 'span', target.summary.textContent).title = target.summary.textContent;
      add(link, 'strong', money(move.change_gbp)).title = signed(move.change_gbp, 'GBP');
      add(link, 'small', `${move.ticker} · ${compactLabel(move.change_pct, {unit:'%', direction:'signed'})}`);
    });

    add(panel, 'h4', 'Sector offsets').className = 'offsets-sector-title';
    if (report.sector_coverage_pct == null) {
      add(panel, 'p', 'No saved opening sector allocation is available for these holdings.');
      return;
    }
    add(panel, 'p', `Estimated GBP contribution using opening sector weights · ${compactLabel(report.sector_coverage_pct, {unit:'%'})} of comparable opening holding value mapped to equity sectors.`).className = 'offsets-note';
    lanes(report.sectors, 'Sectors up', 'Sectors down', (item, sector) => {
      const disclosure = add(item, 'details');
      const row = add(disclosure, 'summary');
      row.className = 'offsets-row';
      add(row, 'span', sector.label);
      add(row, 'strong', money(sector.change_gbp)).title = signed(sector.change_gbp, 'GBP');
      const members = add(disclosure, 'ul');
      members.className = 'offsets-members';
      for (const member of sector.members) {
        const entry = add(members, 'li');
        linkChangeEvidence(add(entry, 'a', member.ticker), links.get(member.ticker));
        add(entry, 'span', money(member.change_gbp)).title = signed(member.change_gbp, 'GBP');
      }
    });
  }

  function renderChanges(data) {
    const section = el('changes-results');
    section.replaceChildren();
    add(section, 'h3', `${compactDateRange(data.start.date, data.end.date)} UTC`);
    const endpoints = [['Start', data.start], ['End', data.end]];
    for (const [label, endpoint] of endpoints) {
      if (endpoint.status === 'missing') {
        add(section, 'p', `${label} · No approved Trading 212 snapshot was saved.`);
      } else if (endpoint.status === 'unavailable') {
        add(section, 'p', `${label} · The saved GBP holdings or capture evidence could not be verified.`);
      }
    }
    if (endpoints.some(([, endpoint]) => endpoint.status !== 'missing')) {
      const snapshots = add(section, 'details');
      add(snapshots, 'summary', 'Snapshot times and ISA values');
      for (const [label, endpoint] of endpoints) {
        if (endpoint.status === 'missing') continue;
        add(snapshots, 'h4', label + ' · ' + formatDay(endpoint.date));
        add(snapshots, 'p', `Saved observation ${when(endpoint.observed_at)}`);
        if (endpoint.status === 'observed') {
          add(snapshots, 'p', `Holdings captured ${when(endpoint.positions_captured_at)} · Account captured ${when(endpoint.account_captured_at)}`);
          add(snapshots, 'p', `Reported ISA value · ${decimal(endpoint.portfolio_denominator, 'GBP')}`);
        }
      }
    }
    if (data.start.status !== 'observed' || data.end.status !== 'observed') return;

    const offsets = add(section, 'div');
    const visuals = add(section, 'div');
    const sectorLinks = new Map();
    add(section, 'h3', 'Holding value changes');
    add(section, 'p', 'Sorted from largest gain to largest loss in reported GBP value. Reported changes can include price moves, FX and trades.');
    const labels = {added:'Added', closed:'Closed', quantity_changed:'Quantity changed',
      quantity_unchanged:'Quantity unchanged', quantity_unavailable:'Quantity unavailable',
      identity_conflict:'Listing identity changed'};
    const holdingTable = add(section, 'div');
    holdingTable.className = 'compact-table';
    const body = exposureTable(holdingTable, ['Holding', 'GBP change', 'Start', 'End'], 'Holding changes');
    const links = new Map();
    for (const [index, holding] of data.holdings.entries()) {
      const row = add(body, 'tr');
      const holdingCell = add(row, 'td');
      const evidence = add(holdingCell, 'details');
      evidence.id = 'change-holding-' + index;
      const summary = add(evidence, 'summary', holding.end.name || holding.start.name || holding.ticker);
      links.set(holding.ticker, {evidence, summary});
      add(evidence, 'small', holding.ticker);
      if (holding.status !== 'quantity_unchanged') add(holdingCell, 'small', labels[holding.status]);
      for (const [side, label] of [[holding.start, 'Start'], [holding.end, 'End']]) {
        add(evidence, 'small', side.present
          ? `${label} · ${decimal(side.value, 'GBP')} · Quantity ${decimal(side.quantity)} · Weight ${percent(side.weight_pct)} · ${side.isin || holding.ticker}`
          : `${label} · No open position`);
      }
      add(evidence, 'small', `Exact change · ${signed(holding.value_change, 'GBP')}`);
      compactCell(row, holding.value_change, {currency:'GBP', direction:'signed'});
      compactCell(row, holding.start.value, {currency:'GBP'});
      compactCell(row, holding.end.value, {currency:'GBP'});
    }
    if (!links.size) add(section, 'p', 'Neither snapshot contains open positions.');

    const cashLabels = {availableToTrade:'Available to trade', inPies:'Cash in pies', reservedForOrders:'Reserved for orders'};
    function weightChanges(title, rows, sector = false) {
      const compact = add(section, 'div');
      compact.className = 'compact-table';
      const body = exposureTable(compact, ['Exposure', 'GBP change', 'Weight change'], title);
      for (const [index, item] of rows.entries()) {
        const row = add(body, 'tr'), cell = add(row, 'td');
        const label = cashLabels[item.label] ?? item.label ?? 'Unclassified';
        const detail = add(cell, 'details');
        const summary = add(detail, 'summary', label);
        if (sector) {
          detail.id = 'change-sector-' + index;
          sectorLinks.set(item.label, {item, evidence:detail, summary});
        }
        add(detail, 'small', `Start · ${decimal(item.start_value, 'GBP')} · ${percent(item.start_weight_pct)}`);
        add(detail, 'small', `End · ${decimal(item.end_value, 'GBP')} · ${percent(item.end_weight_pct)}`);
        add(detail, 'small', `Exact change · ${signed(item.value_change, 'GBP')} · ${signed(item.weight_change_pp)} pp`);
        if (item.members.length) {
          const list = add(detail, 'ul');
          for (const member of item.members) {
            const entry = add(list, 'li');
            const target = links.get(member.ticker);
            if (target) {
              const link = add(entry, 'a', member.ticker);
              linkChangeEvidence(link, target);
            } else add(entry, 'span', member.ticker);
            add(entry, 'small', `${decimal(member.start_value ?? '0', 'GBP')} → ${decimal(member.end_value ?? '0', 'GBP')}`);
          }
        }
        compactCell(row, item.value_change, {currency:'GBP', direction:'signed'});
        compactCell(row, item.weight_change_pp, {unit:' pp', direction:'signed'});
      }
    }
    add(section, 'h3', 'Cash and concentration');
    add(section, 'p', 'Cash comes from the two account captures. Top five uses the largest holdings at each endpoint.');
    const accountChanges = [...data.cash, ...(data.top_five ? [data.top_five] : [])];
    if (accountChanges.length) weightChanges('Cash and concentration changes', accountChanges);
    const missing = Object.keys(cashLabels).filter(key => !data.cash.some(row => row.label === key)).map(key => cashLabels[key]);
    if (!data.top_five) missing.push('Top five holdings');
    if (missing.length) add(section, 'p', `Comparable data unavailable · ${missing.join(', ')}`);

    const dimensions = {sectors:'Sectors', issuer_domiciles:'Country · direct issuer domicile',
      fund_markets:'Country · fund market allocation'};
    add(section, 'h3', 'Classification changes');
    add(section, 'p', 'Sectors use the same categories as Exposures. Coverage is classified GBP value out of observed GBP holding value and can change between snapshots.');
    for (const allocation of data.allocations) {
      const title = dimensions[allocation.dimension];
      add(section, 'h4', title);
      const coverage = side => `${decimal(allocation[side + '_classified'], 'GBP')} of ${decimal(allocation[side + '_observed'], 'GBP')}`;
      add(section, 'p', `Classified value · Start ${coverage('start')} · End ${coverage('end')}`);
      if (!allocation.comparable) add(section, 'p', 'Comparable saved allocations or complete GBP holding values are unavailable at one or both endpoints.');
      else if (allocation.buckets.length) weightChanges(title, allocation.buckets, allocation.dimension === 'sectors');
      else add(section, 'p', 'No observed allocation buckets in this view.');
    }
    renderOffsets(offsets, data, links);
    renderChangeCharts(visuals, data, links, sectorLinks);
  }

  async function loadChanges(start, end) {
    changesRequest?.abort();
    const request = new AbortController();
    changesRequest = request;
    const status = el('changes-status');
    el('changes-results').replaceChildren();
    status.textContent = 'Loading saved endpoints…';
    el('changes-apply').disabled = true;
    el('changes-latest').disabled = true;
    try {
      const response = await fetch(`/api/v1/portfolio/changes?start=${start}&end=${end}`,
        {credentials:'same-origin', cache:'no-store', redirect:'error', signal:request.signal});
      if (changesRequest !== request) return;
      if ([401,403].includes(response.status)) { clear(); window.dispatchEvent(new Event('meridian-session-ended')); return; }
      if (!response.ok) throw new Error('changes_unavailable');
      const data = await response.json();
      if (changesRequest !== request) return;
      if (data.method !== 'observed_portfolio_changes_v1' || data.start.date !== start || data.end.date !== end) {
        throw new Error('changes_mismatch');
      }
      renderChanges(data);
      status.textContent = data.start.status === 'observed' && data.end.status === 'observed'
        ? '' : 'Both dates need usable snapshots for a comparison.';
    } catch {
      if (changesRequest === request) {
        el('changes-results').replaceChildren();
        status.textContent = 'The comparison could not be loaded. Try again.';
      }
    } finally {
      if (changesRequest === request) {
        changesRequest = null;
        el('changes-apply').disabled = false;
        el('changes-latest').disabled = false;
      }
    }
  }

  function exposureRing(parent, title, headline, groups, total) {
    const ring = add(parent, 'div');
    ring.className = 'allocation-chart';
    const canvas = add(ring, 'canvas');
    canvas.width = canvas.height = 196;
    canvas.setAttribute('aria-hidden', 'true');
    const centre = add(ring, 'div');
    add(centre, 'small', title);
    add(centre, 'strong', headline);
    drawExposureRing(canvas, groups, total);
  }

  function exposurePie(section, basis, rows, value, currency, otherLabel = 'Other categories') {
    const chart = add(section, 'figure');
    chart.className = 'exposure-pie';
    add(chart, 'figcaption', basis);
    const marked = rows.filter(row => Number.isFinite(Number(row.value)) && Number(row.value) > 0);
    const unclassified = marked.filter(row => row.unclassified);
    const classified = marked.filter(row => !row.unclassified);
    const palette = [0, 1, 2, 5, 6, 7];
    const toSlice = (row, colour) => ({
      name: row.name, label: decimal(row.value, currency), weight: Number(row.value), colour,
    });
    const slices = classified.slice(0, palette.length).map((row, i) => toSlice(row, palette[i]));
    const other = classified.slice(palette.length);
    if (other.length === 1) {
      slices.push(toSlice(other[0], 3));
    } else if (other.length) {
      slices.push({name: otherLabel, label: `${other.length} combined`,
        weight: other.reduce((total, row) => total + Number(row.value), 0), colour: 3});
    }
    for (const row of unclassified) slices.push(toSlice(row, 4));
    // Floating point is used only for the drawing; the legend uses saved decimal values.
    const total = slices.reduce((sum, row) => sum + row.weight, 0);
    if (!Number.isFinite(total) || total <= 0) {
      add(chart, 'p', 'No positive GBP values available for this chart.');
      return;
    }
    const layout = add(chart, 'div');
    layout.className = 'exposure-pie-content';
    exposureRing(layout, 'Observed value', decimal(value, currency), slices, total);
    const legend = add(layout, 'div');
    legend.className = 'allocation-legend';
    const list = add(legend, 'dl');
    for (const slice of slices) {
      const row = add(list, 'div');
      const label = add(row, 'dt', slice.name);
      add(label, 'i').setAttribute('data-colour', String(slice.colour));
      add(row, 'dd', slice.label);
    }
  }

  function exposureSharePies(section, basis, rows) {
    const chart = add(section, 'figure');
    chart.className = 'exposure-pie exposure-shares';
    add(chart, 'figcaption', basis);
    const rings = add(chart, 'div');
    rings.className = 'exposure-share-grid';
    for (const {name, share} of rows) {
      const weight = share == null ? NaN : Number(share);
      if (!Number.isFinite(weight) || weight < 0 || weight > 100) {
        const unavailable = add(rings, 'div');
        unavailable.className = 'exposure-share-unavailable';
        add(unavailable, 'small', name);
        add(unavailable, 'p', 'Unavailable');
        continue;
      }
      const slices = [{weight, colour: 0}, {weight: 100 - weight, colour: 3}]
        .filter(slice => slice.weight > 0);
      exposureRing(rings, name, percent(share), slices, 100);
    }
  }

  function exposureCells(row, exposure, currency) {
    add(row, 'td', decimal(exposure.value, currency));
    add(row, 'td', percent(exposure.portfolio_pct));
    add(row, 'td', percent(exposure.invested_pct));
  }
  function renderClassification(section, dimension, title, description, data, columns) {
    const allocation = data.exposures[dimension];
    add(section, 'h3', title);
    add(section, 'p', description);
    if (!allocation?.buckets.length) {
      add(section, 'p', allocation ? 'No holdings in this view.' : 'This saved snapshot predates sourced classifications.');
      return;
    }
    add(section, 'p', `Classified: ${decimal(allocation.classified.value, data.currency)} of ${decimal(allocation.observed.value, data.currency)} in observed holdings for this view · ${percent(allocation.classified.invested_pct)} of broker investment value.`);
    exposurePie(section, `${title} · share of observed GBP values`, allocation.buckets.map(bucket => ({
      name: bucket.label ?? 'Unclassified', value: bucket.value, unclassified: bucket.label == null,
    })), allocation.observed.value, data.currency);
    const body = exposureTable(section, ['Allocation', ...columns], title);
    for (const bucket of allocation.buckets) {
      const row = add(body, 'tr'), cell = add(row, 'td');
      const label = bucket.label ?? 'Unclassified';
      holdingLink(cell, label, {kind:'classification', dimension, key:bucket.label, label:`${title} · ${label}`});
      const count = Object.keys(bucket.members).length;
      add(cell, 'small', `${count} contributing ${count === 1 ? 'holding' : 'holdings'}`);
      exposureCells(row, bucket, data.currency);
    }
  }
  function renderExposures(data) {
    const section = el('portfolio-exposures');
    if (!section) return;
    section.replaceChildren();
    add(section, 'h2', 'Portfolio exposures');
    const report = data.exposures;
    if (!report?.holdings) {
      add(section, 'p', report?.availability === 'failed'
        ? 'Exposure calculation was unavailable for this refresh.'
        : 'This saved snapshot has no exposure calculation. A successful broker refresh can publish one.');
      return;
    }
    const currency = data.currency;
    const columns = ['Value', '% of portfolio', '% of invested value'];
    add(section, 'p', `Trading 212 · Holdings captured ${when(report.positions_as_of)}. Account values captured ${when(report.account_as_of)}.`);
    add(section, 'p', `Portfolio denominator: ${decimal(report.portfolio_denominator, currency)} (broker total value). Invested denominator: ${decimal(report.invested_denominator, currency)} (broker investment value). Weights use account-currency values and may differ from 100% across buckets because the requests are separate and some values may be missing.`);
    const observed = report.observed_holdings;
    add(section, 'p', `Holdings with compatible reported values: ${decimal(observed.value, currency)} · ${percent(observed.invested_pct)} of broker investment value.`);
    if (report.missing_values) add(section, 'p', `${report.missing_values} holdings lack a usable value in ${currency}. Tables show known amounts and weights; the concentration rankings may change once those values are known.`);

    add(section, 'h3', 'Concentration');
    add(section, 'p', 'Largest position and combined weights of the largest five and ten positions, using fewer if the account holds fewer. Cash is excluded from the ranked positions.');
    const concentrationLabel = top => top === 1 ? 'Largest position' : `Top ${top}`;
    exposureSharePies(section, 'Concentration · each ring is a share of ISA value', [1, 5, 10].map(top => ({
      name: concentrationLabel(top), share: report.concentration.find(item => item.top === top)?.portfolio_pct,
    })));
    const concentration = exposureTable(section, ['Largest positions', ...columns], 'Concentration measures');
    for (const measure of report.concentration) {
      const row = add(concentration, 'tr');
      const label = concentrationLabel(measure.top);
      add(row, 'td', measure.value == null ? label : `${label} (${measure.position_count} used)`);
      exposureCells(row, measure, currency);
    }
    if (report.missing_values) add(section, 'p', 'Combined concentration weights require a compatible value for every holding.');

    add(section, 'h3', 'Top holdings by reported value');
    const ranked = report.holdings.filter(row => row.value != null);
    if (ranked.length) {
      const figures = new Map(data.positions.map(row => [row.ticker, row]));
      exposurePie(section, 'Holdings · share of observed GBP position values', ranked.map(row => ({
        name: figures.get(row.ticker)?.name || row.ticker, value: row.value,
      })), observed.value, currency, 'Other holdings');
      const body = exposureTable(section, ['Holding', ...columns], 'Top holdings');
      for (const [index, position] of ranked.slice(0, 10).entries()) {
        const row = add(body, 'tr'), cell = add(row, 'td');
        const holding = figures.get(position.ticker);
        holdingLink(cell, `${index + 1}. ${holding?.name || position.ticker}`,
          {kind:'ticker', key:position.ticker, label:holding?.name || position.ticker});
        add(cell, 'small', position.ticker);
        exposureCells(row, position, currency);
      }
    } else add(section, 'p', report.holdings.length
      ? 'No holding has a compatible value to rank.' : 'Trading 212 reported no open positions.');
    if (report.holdings.length) holdingLink(section, 'View all holdings', null);

    add(section, 'h3', 'Listing and quote currencies');
    add(section, 'p', 'Trading 212 position currency, with current broker instrument metadata as a fallback. Values are grouped by trading currency. Economic currency exposure requires underlying issuer or fund data.');
    if (report.quote_currencies.length) {
      exposurePie(section, 'Listing currencies · share of observed GBP values', report.quote_currencies.map(bucket => ({
        name: bucket.quote_currency || 'Unclassified quote currency', value: bucket.value,
        unclassified: !bucket.quote_currency,
      })), observed.value, currency);
      const body = exposureTable(section, ['Quote currency', ...columns], 'Quote currency allocation');
      for (const bucket of report.quote_currencies) {
        const row = add(body, 'tr'), cell = add(row, 'td');
        const label = bucket.quote_currency || 'Unclassified quote currency';
        holdingLink(cell, label, {kind:'quote', key:bucket.quote_currency, label});
        if (bucket.missing_values) add(cell, 'small', `${bucket.missing_values} missing values`);
        exposureCells(row, bucket, currency);
      }
    } else add(section, 'p', 'No holdings to group.');

    renderClassification(section, 'sectors', 'Equity sectors',
      report.sector_rollup_method === 'broad_sectors_v1'
        ? 'Direct shares and fund weights are grouped into broad reporting sectors. Mapped fund categories are shown in the holding drill-down. Unclassified includes fund portions without eligible sector data.'
        : 'Direct shares use reviewed principal-business sectors. Funds use dated manager weights and source categories. Unclassified includes fund portions without eligible sector data.',
      data, columns);
    renderClassification(section, 'issuer_domiciles', 'Direct shares · issuer domicile',
      'Country of incorporation from issuer filings. Coverage shows the direct-share amounts in this view.',
      data, columns);
    renderClassification(section, 'fund_markets', 'Funds · underlying markets',
      'Published market weights from fund managers. Regional figures keep their regional label wherever country detail is unavailable. Unclassified includes unallocated fund weight.',
      data, columns);

    add(section, 'h3', 'Reported cash components');
    const cashComponents = [['availableToTrade','Available to trade'],['inPies','In pies'],['reservedForOrders','Reserved for orders']];
    exposureSharePies(section, 'Cash components · each ring is a share of ISA value', cashComponents.map(([key, name]) => ({
      name, share: report.cash_component_pct[key],
    })));
    const cash = exposureTable(section, ['Component', 'Value', '% of portfolio'], 'Cash component weights');
    for (const [key, label] of cashComponents) {
      const row = add(cash, 'tr');
      add(row, 'td', label);
      add(row, 'td', decimal(data.cash_components[key], currency));
      add(row, 'td', percent(report.cash_component_pct[key]));
    }
    add(section, 'p', 'Shares are calculated separately for each component. Total cash allocation is unavailable because the broker field definitions do not establish that the components are disjoint.');
  }
  function clear() {
    active = false; loading = false; clearTimeout(timer); failures = 0; nextRead = 0; nextManual = 0;
    generation++; controller?.abort(); cancelDetails(); snapshot = null;
    exportRequest?.abort(); exportRequest = null;
    if (el('download-ai-brief')) el('download-ai-brief').disabled = false;
    if (el('ai-brief-status')) { el('ai-brief-status').hidden = true; el('ai-brief-status').textContent = ''; }
    window.meridianPlanning?.clear();
    window.meridianHoldingDetail?.clear();
    window.meridianDiversification?.clear();
    amounts.forEach(id => el(id).textContent = '—');
    el('holdings-body').replaceChildren();
    el('holdings-mobile-list').replaceChildren();
    el('holding-count').textContent = '';
    if (el('cash-reconciliation')) { el('cash-reconciliation').replaceChildren(); el('cash-reconciliation').textContent = '—'; }
    el('snapshot-time').textContent = '—'; el('snapshot-status').textContent = ''; el('refresh-status').textContent = '';
    el('portfolio-exposures')?.replaceChildren();
    pauseHistoryRetry();
    historyRequest?.abort(); historyRequest = null; history = null;
    historyFailures = 0; nextHistoryRead = 0;
    for (const id of ['overview-comparison','overview-drawdown','overview-concentration']) el(id).textContent = '—';
    setOverviewRange(30);
    for (const id of ['overview-chart', 'overview-allocation']) {
      const canvas = el(id);
      canvas.getContext?.('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    }
    renderOverviewAllocation(null);
    renderOverviewHoldings(null);
    el('overview-marked-value').textContent = '';
    for (const id of ['unrealised-pnl','realised-pnl','overview-drawdown']) setOutcomeTone(el(id), null);
    for (const id of ['overview-holding-count','overview-account-time','overview-comparison-period','overview-risk-period','overview-exposure-time']) el(id).textContent = '';
    changesRequest?.abort(); changesRequest = null;
    el('changes-results').replaceChildren();
    el('changes-status').textContent = '';
    el('changes-start').value = ''; el('changes-end').value = '';
    el('changes-apply').disabled = false;
    el('changes-latest').disabled = false;
    riskRequest?.abort(); riskRequest = null; riskLoaded = false;
    el('risk-results').replaceChildren();
    el('risk-exposures').replaceChildren();
    el('risk-status').textContent = '';
    el('risk-start').value = ''; el('risk-end').value = '';
    el('risk-apply').disabled = false;
    el('history-body').replaceChildren();
    fundingDays.clear();
    el('history-performance').replaceChildren();
    el('history-funding-note').hidden = true;
    el('history-point').textContent = '';
    el('history-status').textContent = '';
    const historyCanvas = el('history-chart');
    const historyContext = historyCanvas.getContext?.('2d');
    historyContext?.resetTransform();
    historyContext?.clearRect(0, 0, historyCanvas.width, historyCanvas.height);
    el('history-details').open = false;
    el('history-results').hidden = true;
    el('reload-history').disabled = false;
    tabTrail.length = 0;
    holdingScope = null;
    selectTab('axis-tab', { remember: false });
    el('holding-scope').hidden = true;
    el('holding-scope').textContent = '';
    el('clear-holding-scope').hidden = true;
    el('holding-search').value = ''; el('refresh-broker').disabled = false; document.body.classList.remove('snapshot-ready');
  }
  function renderHoldings() {
    const query = el('holding-search').value.trim().toLowerCase();
    const report = snapshot?.exposures;
    const weights = new Map((report?.holdings || []).map(row => [row.ticker, row]));
    const scopeLabel = el('holding-scope');
    scopeLabel.textContent = holdingScope?.label || '';
    scopeLabel.hidden = el('clear-holding-scope').hidden = !holdingScope;
    const classification = holdingScope?.kind === 'classification' ? report?.[holdingScope.dimension] : null;
    const contributions = classification?.buckets.find(bucket => bucket.label === holdingScope.key)?.members;
    const inScope = row => {
      if (holdingScope?.kind === 'classification') return Object.hasOwn(contributions || {}, row.ticker);
      if (holdingScope?.kind === 'ticker') return row.ticker === holdingScope.key;
      if (holdingScope?.kind === 'quote') return weights.get(row.ticker)?.quote_currency === holdingScope.key;
      return true;
    };
    const rows = (snapshot?.positions || []).filter(row =>
      inScope(row) && `${row.ticker} ${row.name || ''}`.toLowerCase().includes(query));
    const sort = el('holding-sort').value;
    rows.sort((a, b) => {
      if (sort === 'name') return (a.name || a.ticker).localeCompare(b.name || b.ticker);
      if (sort === 'pnl-desc' || sort === 'pnl-asc') {
        const left = a.unrealized_profit_loss, right = b.unrealized_profit_loss;
        if (left == null || right == null) return Number(left == null) - Number(right == null);
        return sort === 'pnl-desc' ? compare(right, left) : compare(left, right);
      }
      return compare(report?.holdings ? weights.get(b.ticker)?.value : b.current_value,
        report?.holdings ? weights.get(a.ticker)?.value : a.current_value);
    });
    const fragment = document.createDocumentFragment();
    const mobile = document.createDocumentFragment();
    const detail = window.meridianHoldingDetail;
    const labelDetailButton = (button, row) => {
      button.type = 'button';
      button.setAttribute('aria-haspopup', 'dialog');
      button.addEventListener('click', () => detail.open(row, snapshot, button, decimal, setOutcomeTone));
    };
    if (!rows.length) add(mobile, 'li', 'No holdings match this view.').className = 'mobile-holdings-empty';
    for (const row of rows) {
      const tr = document.createElement('tr');
      const name = document.createElement('td');
      if (detail) {
        const open = add(name, 'button', row.name || row.ticker);
        open.className = 'holding-link holding-detail-link';
        labelDetailButton(open, row);
      } else {
        name.textContent = row.name || row.ticker;
      }
      const ticker = document.createElement('small'); ticker.textContent = row.ticker;
      const metadataStates = {pending:'metadata pending',missing:'metadata unavailable',stale:'metadata stale',conflict:'metadata needs review'};
      if (metadataStates[row.metadata?.state]) ticker.textContent += ` · ${metadataStates[row.metadata.state]}`;
      const weight = weights.get(row.ticker);
      if (weight?.quote_currency) {
        const source = row.quote_currency_source === 'instrument_metadata'
          ? `broker catalogue, ${when(row.metadata.retrieved_at)}` : 'broker position';
        ticker.textContent += ` · Quote: ${weight.quote_currency} (${source})`;
      }
      name.append(ticker);
      const item = add(mobile, 'li');
      const mobileButton = add(item, 'button');
      mobileButton.className = 'mobile-holding';
      mobileButton.type = 'button';
      if (detail) labelDetailButton(mobileButton, row);
      const identity = add(mobileButton, 'span');
      add(identity, 'strong', row.name || row.ticker);
      add(identity, 'small', row.ticker);
      const figures = add(mobileButton, 'span');
      figures.className = 'mobile-holding-amounts';
      add(figures, 'strong', decimal(row.current_value, row.account_currency));
      outcome(figures, 'small', `PnL ${decimal(row.unrealized_profit_loss, row.account_currency)}`, row.unrealized_profit_loss);
      if (contributions) {
        const contribution = contributions[row.ticker];
        const addContribution = parent => {
          add(parent, 'small', `Bucket contribution: ${decimal(contribution.value, snapshot.currency)} · ${percent(contribution.holding_pct)} of position`);
          if (contribution.source_labels?.length) {
            add(parent, 'small', `Source categories · ${contribution.source_labels.join(', ')}`);
          }
          const source = classification.sources[row.ticker];
          if (source) {
            const link = add(add(parent, 'small'), 'a', `Source · ${formatDay(source.as_of)}`);
            link.href = source.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
          }
        };
        addContribution(name);
        addContribution(item);
      }
      tr.append(name);
      for (const value of [decimal(row.quantity), decimal(row.current_price,row.instrument_currency), decimal(row.current_value,row.account_currency), percent(weight?.portfolio_pct), percent(weight?.invested_pct), decimal(row.total_cost,row.account_currency)]) {
        const cell = document.createElement('td'); cell.textContent = value; tr.append(cell);
      }
      outcome(tr, 'td', decimal(row.unrealized_profit_loss, row.account_currency), row.unrealized_profit_loss);
      fragment.append(tr);
    }
    el('holdings-body').replaceChildren(fragment);
    el('holdings-mobile-list').replaceChildren(mobile);
    el('holding-count').textContent = `${rows.length} of ${snapshot?.positions.length || 0} holdings`;
  }
  async function load() {
    if (loading || document.hidden) return;
    if (Date.now() < nextRead) { schedule(nextRead - Date.now()); return; }
    loading = true;
    generation++; controller?.abort(); cancelDetails(); const version = generation; controller = new AbortController();
    el('snapshot-status').textContent = 'Loading saved broker snapshot…';
    try {
      const response = await fetch('/api/v1/portfolio/snapshot', { credentials:'same-origin', cache:'no-store', redirect:'error', signal:controller.signal });
      if (version !== generation) return;
      if ([401,403].includes(response.status)) { clear(); window.dispatchEvent(new Event('meridian-session-ended')); return; }
      if (response.status === 404) { failures = 0; nextRead = Date.now() + READ_COOLDOWN; el('snapshot-status').textContent = 'No saved snapshot is available yet.'; return; }
      if (!response.ok) throw new Error('unavailable');
      const data = await response.json();
      if (version !== generation) return;
      if (data.source !== 'trading212' || data.basis !== 'broker_reported' || !Array.isArray(data.positions)) throw new Error('invalid');
      snapshot = data;
      window.meridianPlanning?.setSnapshot(data);
      window.meridianDiversification?.setSnapshot(data);
      const values = [data.total_value,data.investments.currentValue,data.cash_components.availableToTrade,data.investments.unrealizedProfitLoss,data.investments.totalCost,data.investments.realizedProfitLoss];
      amounts.forEach((id,index) => el(id).textContent = decimal(values[index],data.currency));
      setOutcomeTone(el('unrealised-pnl'), data.investments.unrealizedProfitLoss);
      setOutcomeTone(el('realised-pnl'), data.investments.realizedProfitLoss);
      el('snapshot-time').textContent = `Trading 212 · ${data.environment.toUpperCase()} account · Account captured ${when(data.account_retrieval.retrieval_completed_at)}; holdings captured ${when(data.positions_retrieval.retrieval_completed_at)}.`;
      const changes = data.holding_changes;
      const additions = changes?.added_tickers || [], closures = changes?.closed_tickers || [];
      el('snapshot-status').textContent = additions.length || closures.length ? `Since previous saved snapshot: ${additions.length} holdings added, ${closures.length} no longer held. These are position observations, not execution confirmations.` : '';
      document.body.classList.add('snapshot-ready'); renderHoldings();
      failures = 0; nextRead = Date.now() + READ_COOLDOWN;
      renderCash(data);
      renderExposures(data);
      renderOverviewSnapshot(data);
      resumeHistory();
      if (!el('risk-panel').hidden) renderRiskExposure(data);
      health(data.refresh_health);
    } catch (error) {
      if (version === generation && error.name !== 'AbortError') {
        backoff();
        el('snapshot-status').textContent = snapshot ? 'Refresh failed. Last successful snapshot remains displayed. Automatic retries are paused.' : 'The saved snapshot could not be loaded. Automatic retries are paused.';
      }
    } finally {
      if (version === generation) {
        loading = false;
        schedule();
      }
    }
  }
  function health(status) {
    const job = status?.jobs?.snapshot;
    if (!job) { el('refresh-status').textContent = 'Hosted broker refresh status is unavailable.'; return; }
    el('refresh-status').textContent = job.error === 'action_required' ? 'Broker refresh requires administrator attention. Last successful snapshot remains displayed.' : job.error ? 'Broker refresh is retrying with backoff. Last successful snapshot remains displayed.' : job.stale ? 'Last broker refresh was over twenty minutes ago. Check the retrieval times and market session.' : 'Automatic refresh every ten minutes. Market quote age is unknown.';
  }
  async function refreshBroker() {
    if (Date.now() < Math.max(nextManual, failures ? nextRead : 0)) {
      el('refresh-status').textContent = 'Refresh is cooling down. Please wait before trying again.';
      return;
    }
    nextManual = Date.now() + READ_COOLDOWN;
    const version = generation;
    el('refresh-broker').disabled = true;
    el('refresh-status').textContent = 'Refreshing Trading 212…';
    try {
      const cookies = document.cookie.split(';').map(x => x.trim()).filter(x => x.startsWith('__Host-meridian_csrf='));
      const csrf = cookies.length === 1 ? cookies[0].slice(cookies[0].indexOf('=') + 1) : '';
      const response = await fetch('/api/v1/portfolio/refresh', {method:'POST', credentials:'same-origin', cache:'no-store', redirect:'error', headers:{'X-CSRF-Token':csrf}});
      if (version !== generation) return;
      if ([401,403].includes(response.status)) { clear(); window.dispatchEvent(new Event('meridian-session-ended')); return; }
      if (!response.ok) { backoff(); schedule(); el('refresh-status').textContent = 'Broker refresh is unavailable. Last successful snapshot remains displayed. Retries are paused.'; return; }
      const result = await response.json();
      if (version !== generation) return;
      schedule(READ_COOLDOWN);
      if (result.status === 'queued') el('refresh-status').textContent = 'Broker refresh queued. This view updates automatically.';
      if (result.status === 'deferred') el('refresh-status').textContent = 'Refresh is already running or waiting for the shared rate limit.';
      if (result.status === 'failed' || result.status === 'unavailable') el('refresh-status').textContent = 'Broker refresh failed. Last successful snapshot remains displayed.';
    } catch { if (version === generation) { backoff(); schedule(); el('refresh-status').textContent = 'Broker refresh is unavailable. Last successful snapshot remains displayed. Retries are paused.'; } }
    finally { el('refresh-broker').disabled = false; }
  }
  function setOverviewRange(days) {
    overviewRange = days;
    for (const range of [30, 90]) el(`overview-${range}d`).setAttribute('aria-pressed', String(days === range));
    renderOverviewChart();
  }
  for (const range of [30, 90]) el(`overview-${range}d`).addEventListener('click', () => setOverviewRange(range));
  for (const [tab] of tabs) {
    el(tab).addEventListener('click', () => selectTab(tab));
    el('mobile-' + tab).addEventListener('click', () => {
      selectTab(tab);
      el('workspace-path').focus?.();
    });
  }
  el('mobile-more').addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !el('mobile-more').open) return;
    el('mobile-more').open = false;
    el('mobile-more-toggle').focus?.();
  });
  el('workspace-back').addEventListener('click', goBack);
  el('clear-holding-scope').addEventListener('click', () => showHoldings(null));
  el('holding-search').addEventListener('input',renderHoldings); el('holding-sort').addEventListener('change',renderHoldings);
  el('reload-snapshot').addEventListener('click',load);
  el('reload-history').addEventListener('click', () => {
    historyFailures = 0;
    nextHistoryRead = 0;
    return loadHistory();
  });
  el('history-cash-link').addEventListener('click', () => {
    selectTab('cash-tab');
    el('cash-heading').focus?.();
  });
  for (const [button, tab] of [
    ['overview-history', 'history-tab'],
    ['overview-chart-history', 'history-tab'],
    ['overview-risk', 'risk-tab'],
    ['overview-exposures', 'exposures-tab'],
    ['overview-allocation-exposures', 'exposures-tab'],
    ['overview-holdings', 'holdings-tab'],
  ]) {
    el(button).addEventListener('click', () => {
      selectTab(tab);
      el(tab).focus?.();
    });
  }
  el('changes-filter').addEventListener('submit', event => {
    event.preventDefault();
    const start = el('changes-start').value, end = el('changes-end').value;
    if (!start || !end || start >= end) {
      el('changes-status').textContent = 'Choose a start date before the end date.';
      return;
    }
    void loadChanges(start, end);
  });
  el('changes-latest').addEventListener('click', () => {
    const recent = latestChangesDates();
    if (recent.length < 2) {
      el('changes-status').textContent = 'Two saved dates are needed. Reload History if the dates have not loaded.';
      return;
    }
    el('changes-start').value = recent[0].date;
    el('changes-end').value = recent[1].date;
    void loadChanges(recent[0].date, recent[1].date);
  });
  el('risk-filter').addEventListener('submit', event => {
    event.preventDefault();
    const start = el('risk-start').value;
    const end = el('risk-end').value;
    if (!start || !end || start >= end) {
      el('risk-status').textContent = 'Choose a start date before the end date.';
      return;
    }
    void loadRisk(start, end);
  });
  el('download-ai-brief')?.addEventListener('click', async () => {
    if (!active || exportRequest) return;
    const button = el('download-ai-brief'), status = el('ai-brief-status');
    const request = new AbortController();
    exportRequest = request;
    button.disabled = true;
    status.hidden = false;
    status.textContent = 'Preparing your brief…';
    try {
      const response = await fetch('/api/v1/portfolio/export?format=markdown', {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: request.signal,
      });
      if (exportRequest !== request) return;
      if ([401, 403].includes(response.status)) {
        clear(); window.dispatchEvent(new Event('meridian-session-ended')); return;
      }
      const filename = /^attachment; filename="(meridian-portfolio-\d{4}-\d{2}-\d{2}\.md)"$/.exec(
        response.headers.get('content-disposition') ?? '',
      )?.[1];
      if (!response.ok || !filename) throw new Error('export_unavailable');
      const file = await response.blob();
      if (exportRequest !== request) return;
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url; link.download = filename;
      document.body.append(link);
      link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status.textContent = 'Download started.';
    } catch {
      if (exportRequest === request) status.textContent = 'The AI brief is unavailable. Try again shortly.';
    } finally {
      if (exportRequest === request) { exportRequest = null; button.disabled = false; }
    }
  });
  el('risk-reset').addEventListener('click', () => { void loadRisk(); });
  el('history-chart').addEventListener('click', event => {
    if (!history) return;
    const plot = historyPlot(el('history-chart'));
    inspectDay(Math.round((event.offsetX - plot.left) * (history.days.length - 1) / (plot.right - plot.left)));
  });
  el('history-chart').addEventListener('keydown', event => {
    if (!history || !['ArrowLeft','ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    inspectDay(historyIndex + (event.key === 'ArrowLeft' ? -1 : 1));
  });
  el('history-previous-day').addEventListener('click', () => { if (history) inspectDay(historyIndex - 1); });
  el('history-next-day').addEventListener('click', () => { if (history) inspectDay(historyIndex + 1); });
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => { if (history && activeTab === 'history-tab') drawHistory(); })
      .observe(el('history-chart-viewport'));
  }
  el('refresh-broker').addEventListener('click',refreshBroker);
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    pauseHistoryRetry();
    if (active && !document.hidden) {
      void load();
      resumeHistory();
    }
  });
  window.meridianSnapshot = {load,clear,start};
})();
