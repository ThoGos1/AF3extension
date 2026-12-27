// ==UserScript==
// @name         AlphaFold Server Helper (Violentmonkey)
// @namespace    af3-extension
// @version      1.9.2
// @description  Auto-start imported/saved jobs and show contents and scores in the job list, and all AlphaFold metrics on results pages of alphafoldserver.com
// @match        https://alphafoldserver.com/*
// @run-at       document-idle
// @inject-into  content
// @noframes
// @grant        GM.xmlHttpRequest
// @connect      alphafoldserver.com
// @connect      www.gstatic.com
// ==/UserScript==

/*
 * The script only drives the site's own buttons and reads the same result files
 * the results page reads. GM.xmlHttpRequest is only a fallback for when the
 * browser refuses a download made from the script's own context.
 *
 * The site enforces Trusted Types: build DOM with createElement/textContent, never innerHTML.
 */
(() => {
  'use strict';

  const SCORES_KEY = 'af3h:scores';
  const AUTOSTART_KEY = 'af3h:autostart';
  const MAX_CACHED = 2000;
  const PARALLEL_FETCHES = 2;
  const MAX_ATTEMPTS = 3;
  const RETRY_MS = 60_000;
  const TIMEOUT_MS = 90_000;

  // ---------- helpers ----------

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const enabled = (b) => !!b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';

  async function waitFor(fn, timeout = 10_000) {
    const end = Date.now() + timeout;
    for (;;) {
      const value = fn();
      if (value) return value;
      if (Date.now() > end) return null;
      await sleep(100);
    }
  }

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function load(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback;
    }
  }

  function save(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch { /* storage full or blocked: carry on without persistence */ }
  }

  // ---------- reading the job table ----------

  const jobRows = () => $$('gdm-af-history tr').filter((r) => $('gdm-af-job-icon', r));
  const nameCell = (row) => $('.mat-column-name', row);
  const isDraft = (row) => clean($('gdm-af-job-icon mat-icon', row)?.textContent) === 'edit_document';

  // Text nodes only, so our own badges are never read as part of the name.
  const jobName = (row) =>
    clean([...(nameCell(row)?.childNodes || [])].filter((n) => n.nodeType === 3).map((n) => n.data).join(' '));

  const draftKey = (row) => `${jobName(row)}|${clean($('.mat-column-date', row)?.textContent)}`;

  // ---------- scores ----------

  const scores = load(SCORES_KEY, {});
  const partial = {}; // id -> whatever has loaded so far
  const attempts = new Map(); // id -> { count, retryAt, message }
  const active = new Set();
  const queue = new Map(); // id -> base URL

  // The table does not expose job IDs, so ask for the same job list the page itself loads
  // (a read-only request) and match it to the rows by status, name and modified time.
  const LIST_RPC = 'IbBsAc';
  const LIST_COOLDOWN_MS = 10_000;
  const KINDS = { 1: 'pending', 3: 'fold', 4: 'failed', 5: 'draft', 6: 'example' }; // the site's status codes
  const ICONS = { check_circle: 'fold', error: 'failed', edit_document: 'draft', rocket_launch: 'example' };
  const hasResults = (kind) => kind === 'fold' || kind === 'example';
  let jobIndex = new Map(); // key -> [ref, ...] in table order
  let listError = '';
  let listLoading = false;
  let listLoadedAt = 0;

  const rowKind = (row) => ICONS[clean($('gdm-af-job-icon mat-icon', row)?.textContent)] || 'pending'; // pending shows a spinner
  const rowKey = (row) => `${rowKind(row)}|${draftKey(row)}`;

  const resultHost = (kind) => (kind === 'example' ? 'https://www.gstatic.com/alphafoldserver' : `${location.origin}/_/v2/folds`);

  function formatDate(seconds) { // same format as the site's "Modified" column
    const d = new Date(seconds * 1000);
    const two = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
  }

  // Field `n` of a message in Google's array encoding; sparse fields may sit in a trailing object.
  function field(message, n) {
    if (!Array.isArray(message)) return undefined;
    const last = message[message.length - 1];
    const sparse = last && typeof last === 'object' && !Array.isArray(last) ? last : null;
    const v = message[n - 1];
    return v !== undefined && v !== null && v !== sparse ? v : sparse?.[n];
  }

  // Names behind the site's numeric codes, in its own wording. Position in the list = code.
  const IONS = [null,
    'Mg²⁺',
    'Zn²⁺',
    'Cl⁻',
    'Ca²⁺',
    'Na⁺',
    'Mn²⁺',
    'K⁺',
    'Fe³⁺',
    'Cu²⁺',
    'Co²⁺',
  ];
  const LIGANDS = [null,
    'ADP – Adenosine disphosphate',
    'ATP – Adenosine triphosphate',
    'AMP – Adenosine phosphate',
    'GTP – Guanosine-5\'-triphosphate',
    'GDP – Guanosine-5\'-diphosphate',
    'FAD – Flavin-adenine dinucleotide',
    'NAD – Nicotinamide-adenine-dinucleotide',
    'NAP – Nicotinamide-adenine-dinucleotide-phosphate (NADP)',
    'NDP – Dihydro-nicotinamide-adenine-dinucleotide-phosphate (NADPH)',
    'HEM – Heme',
    'HEC – Heme C',
    'PLM – Palmitic acid',
    'OLA – Oleic acid',
    'MYR – Myristic acid',
    'CIT – Citric acid',
    'CLA – Chlorophyll A',
    'CHL – Chlorophyll B',
    'BCL – Bacteriochlorophyll A',
    'BCB – Bacteriochlorophyll B',
  ];
  const PROTEIN_MODS = [null,
    'Phosphoserine',
    'Phosphothreonine',
    'O-Phospho-L-tyrosine',
    'N1-Phosphohistidine',
    'ND1-Phosphohistidine',
    'N6-Acetyl-L-lysine',
    'N-Dimethyl-L-lysine',
    'N-Trimethyllysine',
    'N6-Methyllysine',
    'N3, N4-Dimethyl-L-arginine',
    '5-Methyl-L-arginine',
    'Malonyl cysteine',
    '4-Hydroxyproline',
    '3-Hydroxyproline',
    '5-Hydroxylysine',
    '3-Hydroxyasparagine',
    'S-Palmitoyl-L-cysteine',
    'L-3-Aminosuccinimide',
    'S-Nitroso-Cysteine',
    'N1-Formyl-Tryptophan',
    'N-6-Crotonyl-L-Lysine',
    'Citrulline',
    'Homocitrulline',
  ];
  const DNA_MODS = [null,
    '5-Methyl-2-Deoxy-Cytidine',
    'N4-Methyl-2-Deoxy-Cytidine',
    '5-Hydroxymethyl-2-Deoxy-Cytidine',
    '6-O-Methyl Guanosine',
    'N6-Methyl-2-Deoxy-Adenosine',
    '5-Carboxy-2-Deoxy-Cytidine',
    '8-oxoguanine',
    '5-Formylcytosine',
    'abasic dideoxyribose',
  ];
  const RNA_MODS = [null,
    'Pseudouridine',
    '5-Methylcytidine',
    '02\'-Methylcytidine',
    '4N,02\'-Methylcytidine',
    '5-Methyluridine',
    '02\'-Methyluridine',
    '3-Methyluridine',
    '2\'0-Methyladenosine',
    '6N-Dimethyladenosine',
    'N6-Methyladenosine',
    '2N-Methylguanosine',
    'O2\'-Methylguanosine',
    '7N-Methyl-8-Hydroguanosine',
    '5-Formylcytosine',
  ];

  // One symbol per kind of modification: [name pattern, label, meaning, shape, background, text colour].
  // The first match wins, so specific patterns come before general ones such as "methyl".
  // Hexagons are oxidation chemistry, pills are lipids, squares are other small groups.
  const SYMBOLS = [
    [/phospho/i, 'P', 'Phosphorylation', 'circle', '#ffd21f', '#1f1f1f'],
    [/glycan/i, 'G', 'Glycan', 'triangle', '#d93025', '#fff'],
    [/nitroso/i, 'NO', 'Nitrosylation', 'hexagon', '#a142f4', '#fff'],
    [/hydroxy/i, 'OH', 'Hydroxylation', 'hexagon', '#c5221f', '#fff'],
    [/oxo|oxid/i, 'O', 'Oxidation', 'hexagon', '#c5221f', '#fff'],
    [/sulf/i, 'S', 'Sulfation', 'circle', '#b5cc18', '#1f1f1f'],
    [/acetyl/i, 'Ac', 'Acetylation', 'square', '#1a73e8', '#fff'],
    [/crotonyl/i, 'Cr', 'Crotonylation', 'square', '#5f6368', '#fff'],
    [/malonyl/i, 'Mal', 'Malonylation', 'square', '#7b5e00', '#fff'],
    [/palmitoyl|myristoyl/i, 'Lip', 'Lipidation', 'pill', '#8d4b1f', '#fff'],
    [/formyl/i, 'Fo', 'Formylation', 'square', '#b80672', '#fff'],
    [/carboxy/i, 'Cx', 'Carboxylation', 'square', '#a50e0e', '#fff'],
    [/homocitrulline/i, 'Cb', 'Carbamylation', 'square', '#00695c', '#fff'],
    [/citrulline/i, 'Cit', 'Citrullination', 'square', '#00796b', '#fff'],
    [/succinimide/i, 'Su', 'Succinimide', 'square', '#455a64', '#fff'],
    [/pseudouridine/i, 'Ψ', 'Pseudouridine', 'square', '#3949ab', '#fff'],
    [/abasic/i, 'Ab', 'Abasic site', 'square', '#3c4043', '#fff'],
    [/amid(e|ation|ated)/i, 'NH₂', 'Amidation', 'square', '#0b57d0', '#fff'],
    [/methyl/i, 'Me', 'Methylation', 'square', '#188038', '#fff'],
  ];

  // Everything in a job besides its protein chains: [{ type, label, title, count, details }]
  function jobContents(input) {
    const found = new Map();
    const add = (type, label, count, title = label) => {
      const key = `${type}|${title}`;
      if (!found.has(key)) found.set(key, { type, label, title, count: 0, details: {} });
      const entry = found.get(key);
      entry.count += count;
      return entry;
    };
    // Modifications are grouped into symbols; the exact names are only in the tooltip.
    const addMod = (name, count, detail = name) => {
      const symbol = SYMBOLS.find(([pattern]) => pattern.test(name));
      if (!symbol) {
        add('mod', name, count);
        return;
      }
      const { details } = add('symbol', symbol[1], count, symbol[2]);
      details[detail] = (details[detail] || 0) + count;
    };
    const copies = (message, n) => Number(field(message, n) ?? 1);
    const addMods = (list, names, chainCopies) => {
      for (const mod of list || []) addMod(names[field(mod, 1)] || 'Unknown modification', chainCopies);
    };

    for (const entity of field(input, 2) || []) {
      const protein = field(entity, 1);
      const ligand = field(entity, 3);
      const ion = field(entity, 4);
      const dna = field(entity, 5);
      const rna = field(entity, 6);
      if (protein) {
        const n = copies(protein, 7);
        addMods(field(protein, 6), PROTEIN_MODS, n);
        for (const glycan of field(protein, 3) || []) addMod('Glycan', n, field(glycan, 1));
      } else if (ligand) {
        const custom = field(field(field(ligand, 3), 1), 1); // a CCD code typed in by the user
        const title = custom ? String(custom).replace(/^CCD_/, '') : LIGANDS[field(ligand, 1)] || 'Unknown ligand';
        add('ligand', title.split(' – ')[0], copies(ligand, 2), title);
      } else if (ion) {
        add('ion', IONS[field(ion, 1)] || 'Unknown ion', copies(ion, 2));
      } else if (dna) {
        add('nucleic', 'DNA', copies(dna, 3));
        addMods(field(dna, 4), DNA_MODS, copies(dna, 3));
      } else if (rna) {
        add('nucleic', 'RNA', copies(rna, 3));
        addMods(field(rna, 4), RNA_MODS, copies(rna, 3));
      }
    }
    const order = ['nucleic', 'ligand', 'ion', 'symbol', 'mod'];
    return [...found.values()].sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
  }

  function pageToken() {
    for (const script of document.scripts) {
      const m = script.textContent.match(/"SNlM0e":("(?:[^"\\]|\\.)*")/);
      if (m) return JSON.parse(m[1]);
    }
    return null;
  }

  function parseJobList(text) {
    const envelope = JSON.parse(text.slice(text.indexOf('[')));
    const reply = envelope.find((e) => e[0] === 'wrb.fr' && e[1] === LIST_RPC);
    if (typeof reply?.[2] !== 'string') throw new Error('unexpected job list reply (try reloading the page)');
    const jobs = (field(JSON.parse(reply[2]), 1) || []).map((job) => ({
      id: field(field(job, 1), 1),
      kind: KINDS[field(job, 2)],
      name: clean(field(field(job, 7), 1)),
      contents: jobContents(field(job, 7)),
      seconds: Number(field(field(job, 9), 1) || 0),
    })).filter((job) => job.kind && job.id);
    jobs.sort((a, b) => b.seconds - a.seconds); // the table's order

    const index = new Map();
    for (const { id, kind, name, seconds, contents } of jobs) {
      const key = `${kind}|${name || id}|${formatDate(seconds)}`;
      if (!index.has(key)) index.set(key, []);
      index.get(key).push({ id, contents, base: `${resultHost(kind)}/${id}/0` }); // 0 = top-ranked model, as on the results page
    }
    return index;
  }

  async function loadJobList() {
    if (listLoading || Date.now() - listLoadedAt < LIST_COOLDOWN_MS) return;
    listLoading = true;
    try {
      const body = new URLSearchParams({ 'f.req': JSON.stringify([[[LIST_RPC, '[]', null, 'generic']]]) });
      const token = pageToken();
      if (token) body.set('at', token);
      jobIndex = parseJobList(await getText(
        `${location.origin}/_/AlphaFoldUi/data/batchexecute?rpcids=${LIST_RPC}&source-path=%2F`,
        body.toString(),
      ));
      listError = '';
    } catch (err) {
      listError = `Job list: ${err.message}`;
      console.warn('[AF3 helper]', listError);
    } finally {
      listLoading = false;
      listLoadedAt = Date.now();
      setTimeout(refresh, LIST_COOLDOWN_MS + 100); // look again for rows that are still unmatched
      refresh();
    }
  }

  // Returns the job behind a row, or a string saying why it is unknown.
  function resultRef(row, rows) {
    const key = rowKey(row);
    const matches = jobIndex.get(key);
    if (!matches) return listError || (listLoadedAt ? 'Not in the job list yet' : 'Loading…');
    if (matches.length === 1) return matches[0];
    const twins = rows.filter((r) => rowKey(r) === key);
    return twins.length === matches.length
      ? matches[twins.indexOf(row)]
      : 'Several jobs share this name and time';
  }

  const POST_HEADERS = {
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    'X-Same-Domain': '1',
  };

  async function viaFetch(url, body) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body && { method: 'POST', headers: POST_HEADERS, body }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }

  function viaManager(url, body) {
    return new Promise((resolve, reject) => {
      if (typeof GM === 'undefined' || !GM.xmlHttpRequest) {
        reject(new Error('no fallback available'));
        return;
      }
      const fail = (why) => () => reject(new Error(why));
      const request = GM.xmlHttpRequest({
        method: body ? 'POST' : 'GET',
        url,
        ...(body && { headers: POST_HEADERS, data: body }),
        timeout: TIMEOUT_MS,
        onload: (r) => (r.status >= 200 && r.status < 300 ? resolve(r.responseText) : reject(new Error(`HTTP ${r.status}`))),
        onerror: fail('network error'),
        ontimeout: fail('timed out'),
        onabort: fail('aborted'),
      });
      request?.catch?.(reject);
    });
  }

  async function getText(url, body) {
    try {
      return await viaFetch(url, body);
    } catch (first) {
      try {
        return await viaManager(url, body);
      } catch (second) {
        throw new Error(`${first.message}; ${second.message}`);
      }
    }
  }

  // Mean pLDDT over all atoms. AlphaFold stores per-atom pLDDT in the B-factor column.
  function meanPlddt(cif) {
    const columns = [];
    let sum = 0;
    let n = 0;
    let bCol = -1;
    for (const line of cif.split('\n')) {
      if (line.startsWith('_atom_site.')) {
        columns.push(line.trim().slice('_atom_site.'.length));
        bCol = columns.indexOf('B_iso_or_equiv');
      } else if (bCol >= 0 && (line.startsWith('ATOM') || line.startsWith('HETATM'))) {
        // Quoted atom names (e.g. "O5'") contain no spaces, so splitting on whitespace is safe.
        const v = parseFloat(line.trim().split(/\s+/)[bCol]);
        if (Number.isFinite(v)) {
          sum += v;
          n++;
        }
      }
    }
    if (!n) throw new Error('no pLDDT values in model.cif');
    return sum / n;
  }

  async function fetchScores(id, base) {
    active.add(id);
    const job = (partial[id] ||= {});
    const errors = [];
    const part = async (label, file, use) => {
      try {
        use(await getText(`${base}/${file}`));
        refresh(); // show each score as soon as it is known
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    };
    const number = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

    await Promise.all([
      job.ptm === undefined && part('pTM/ipTM', 'summary_confidences.json', (text) => {
        const summary = JSON.parse(text.replace(/\bNaN\b/g, 'null'));
        job.iptm = number(summary.iptm);
        job.ptm = number(summary.ptm);
      }),
      job.plddt === undefined && part('pLDDT', 'model.cif', (text) => {
        job.plddt = Math.round(meanPlddt(text) * 10) / 10;
      }),
    ]);

    active.delete(id);
    if (errors.length) {
      const count = (attempts.get(id)?.count || 0) + 1;
      attempts.set(id, { count, retryAt: Date.now() + RETRY_MS, message: errors.join(' | ') });
      console.warn(`[AF3 helper] scores for ${id} failed: ${errors.join(' | ')}`);
      setTimeout(refresh, RETRY_MS + 100);
    } else {
      scores[id] = job;
      delete partial[id];
      attempts.delete(id);
      const ids = Object.keys(scores);
      for (const old of ids.slice(0, Math.max(0, ids.length - MAX_CACHED))) delete scores[old];
      save(SCORES_KEY, scores);
    }
    refresh();
  }

  function pumpScores() {
    for (const [id, base] of queue) {
      if (active.size >= PARALLEL_FETCHES) return;
      queue.delete(id);
      fetchScores(id, base);
    }
  }

  // pLDDT uses AlphaFold's own colour bands; ipTM/pTM use the cut-offs from the AlphaFold Server FAQ.
  const level = {
    plddt: (v) => (v >= 90 ? 'vhigh' : v >= 70 ? 'high' : v >= 50 ? 'low' : 'vlow'),
    ptm: (v) => (v >= 0.5 ? 'good' : 'bad'),
    iptm: (v) => (v >= 0.8 ? 'good' : v >= 0.6 ? 'mid' : 'bad'),
  };

  function badge(label, value, kind, digits, failed) {
    if (value === undefined) {
      return el('span', { className: 'af3h-badge af3h-none', textContent: `${label} ${failed ? '?' : '…'}` });
    }
    return el('span', {
      className: `af3h-badge af3h-${value === null ? 'none' : level[kind](value)}`,
      title: value === null ? `${label} is not defined for this job (e.g. a single chain has no ipTM)` : `${label}, top-ranked model`,
      textContent: `${label} ${value === null ? '–' : value.toFixed(digits)}`,
    });
  }

  // Adds our two cells in front of the site's date column, copying that cell so they get the
  // table's styling. Works for the header row too.
  function ourCells(row) {
    const date = $('.mat-column-date', row);
    if (!date) return null;
    return ['af3h-contents', 'af3h-metrics'].map((name) => {
      let cell = $(`.${name}`, row);
      if (!cell) {
        cell = date.cloneNode(false);
        cell.className = [...date.classList].filter((c) => !/column-date$/.test(c)).concat(name).join(' ');
        date.before(cell);
      }
      return cell;
    });
  }

  // Replaces a cell's content only when `state` changed, so refreshing does not disturb the page.
  function fill(cell, state, build) {
    if (cell.dataset.state === state) return;
    cell.dataset.state = state;
    cell.replaceChildren(...build());
  }

  const note = (text) => () => [el('span', { className: 'af3h-error', textContent: text })];

  function contentBadges(contents) {
    if (!contents.length) return [el('span', { textContent: '–', title: 'Only protein chains' })];
    return [el('div', { className: 'af3h-scores' }, ...contents.map(({ type, label, title, count, details }) => {
      const times = count > 1 ? ` ×${count}` : '';
      if (type === 'symbol') {
        const [, , , shape, background, color] = SYMBOLS.find((x) => x[2] === title);
        const mark = el('span', { className: `af3h-mark af3h-${shape}`, textContent: label });
        Object.assign(mark.style, { background, color });
        const kinds = Object.entries(details).map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(', ');
        return el('span', { className: 'af3h-symbol', title: `${title}: ${kinds}` }, mark, times);
      }
      return el('span', {
        className: `af3h-badge af3h-${type}`,
        title: count > 1 ? `${title}, ${count} copies` : title,
        textContent: (label.length > 28 ? `${label.slice(0, 27)}…` : label) + times,
      });
    }))];
  }

  function retryButton(id, message) {
    const b = el('button', { type: 'button', className: 'af3h-retry', textContent: 'Retry', title: message });
    b.addEventListener('click', (e) => {
      e.stopPropagation(); // do not open the job
      attempts.delete(id);
      refresh();
    });
    return b;
  }

  function renderScores() {
    const header = ourCells($('gdm-af-history th.mat-column-date')?.parentElement || el('tr'));
    if (header) {
      fill(header[0], 'header', () => ['Also contains']);
      fill(header[1], 'header', () => ['Metrics']);
    }

    queue.clear(); // only fetch for rows that are on screen now
    const rows = jobRows();
    let unmatched = false;
    for (const row of rows) {
      const cells = ourCells(row); // every row needs both, or the columns would not line up
      if (!cells) continue;
      const [contentsCell, cell] = cells;
      const ref = resultRef(row, rows);
      if (typeof ref === 'string') {
        unmatched = true;
        fill(contentsCell, ref, note(ref));
        fill(cell, '', () => []);
        continue;
      }
      fill(contentsCell, JSON.stringify(ref.contents), () => contentBadges(ref.contents));
      if (!hasResults(rowKind(row))) {
        fill(cell, '', () => []);
        continue;
      }
      const done = scores[ref.id];
      const s = done || partial[ref.id] || {};
      const tried = attempts.get(ref.id);
      const failed = !done && !active.has(ref.id) && !!tried && (tried.count >= MAX_ATTEMPTS || tried.retryAt > Date.now());
      if (!done && !failed && !active.has(ref.id)) queue.set(ref.id, ref.base);

      const state = JSON.stringify([ref.id, s.plddt ?? `${s.plddt}`, s.ptm ?? `${s.ptm}`, s.iptm ?? `${s.iptm}`, failed && tried.message]);
      fill(cell, state, () => {
        const box = el('div', { className: 'af3h-scores' },
          badge('pLDDT', s.plddt, 'plddt', 1, failed),
          badge('pTM', s.ptm, 'ptm', 2, failed),
          badge('ipTM', s.iptm, 'iptm', 2, failed));
        if (failed) box.append(retryButton(ref.id, tried.message), el('span', { className: 'af3h-error', textContent: tried.message }));
        return [box];
      });
    }
    if (unmatched) loadJobList();
    pumpScores();
  }

  // ---------- starting saved jobs ----------

  let running = false;
  let stopRequested = false;
  let status = '';

  const createButton = () => $('gdm-af-request .create-request');
  const previewDialog = () => $('gdm-af-preview-dialog');
  const snackbars = () => $$('.mat-mdc-snack-bar-container');

  function setStatus(text) {
    status = text;
    renderPanel();
  }

  function remainingJobs() {
    const text = clean($('gdm-af-request .remaining-jobs')?.textContent);
    return /^\d+$/.test(text) ? Number(text) : null;
  }

  function draftChip() {
    return $$('gdm-af-history mat-chip-option').find((c) => /saved draft/i.test(c.textContent));
  }

  async function setDraftFilter(on) {
    const chip = draftChip();
    if (!chip || chip.classList.contains('mat-mdc-chip-selected') === on) return false;
    ($('button', chip) || chip).click();
    await sleep(400);
    return true;
  }

  // Where the control bar sits on screen. Holding on to that, rather than to a scroll offset,
  // keeps the view steady even when the editor above it grows or shrinks.
  const barTop = () => (panel?.root.isConnected ? panel.root.getBoundingClientRect().top : null);

  function restoreView(top) {
    if (top === null || barTop() === null) return;
    const scrollers = [];
    for (let n = panel.root.parentElement; n; n = n.parentElement) {
      if (n === document.scrollingElement || /auto|scroll/.test(getComputedStyle(n).overflowY)) scrollers.push(n);
    }
    for (const n of scrollers) n.scrollBy({ top: barTop() - top, behavior: 'instant' });
    if (barTop() < 0 || barTop() > innerHeight - 40) {
      for (const n of scrollers) n.scrollTo({ top: 0, behavior: 'instant' });
    }
  }

  async function clickPager(which) {
    const b = $(`gdm-af-history .mat-mdc-paginator-navigation-${which}`);
    if (!enabled(b)) return false;
    const top = barTop();
    b.click();
    await sleep(50); // the site scrolls to the page controls right after a page change
    restoreView(top);
    await sleep(200);
    return true;
  }

  async function firstPage() {
    while (await clickPager('previous'));
  }

  const sizeSelect = () => $('gdm-af-history mat-paginator mat-select, gdm-af-history .mat-mdc-paginator mat-select');
  const numberIn = (node) => Number(clean(node?.textContent).replace(/\D/g, ''));
  const pageSize = () => numberIn($('.mat-mdc-select-value-text', sizeSelect() || el('div')) || $('.mat-mdc-select-value', sizeSelect() || el('div')));

  function sizeOptions() {
    const id = sizeSelect()?.getAttribute('aria-controls');
    const listbox = (id && document.getElementById(id)) || $('.mat-mdc-select-panel');
    return listbox ? $$('mat-option', listbox).filter((o) => numberIn(o) > 0) : [];
  }

  // Different ways to open the menu, in case the browser or site ignores one of them.
  const pressKey = (node, key, keyCode) => node.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, keyCode, bubbles: true, cancelable: true }));
  const MENU_OPENERS = [
    (select) => $('.mat-mdc-select-trigger', select)?.click(),
    (select) => $('.mat-mdc-paginator-touch-target', select.closest('mat-paginator, .mat-mdc-paginator'))?.click(),
    (select) => { select.focus({ preventScroll: true }); pressKey(select, 'Enter', 13); },
  ];

  // Picks the highest entry in the site's "items per page" menu and leaves it there.
  // Returns that number, or null if the menu could not be used.
  async function showMostPerPage() {
    if (!(await waitFor(() => pageSize() > 0, 15_000))) return null; // the list may still be loading
    const top = barTop();
    let result = null;
    for (const open of [...MENU_OPENERS, ...MENU_OPENERS]) {
      if (!sizeSelect()) break;
      if (!sizeOptions().length) open(sizeSelect());
      const options = await waitFor(() => (sizeOptions().length ? sizeOptions() : null), 1500);
      if (!options) continue;
      const target = options.reduce((a, b) => (numberIn(b) > numberIn(a) ? b : a));
      const highest = numberIn(target);
      target.click(); // if it was already chosen, this just closes the menu
      await waitFor(() => !sizeOptions().length, 2000);
      if (await waitFor(() => pageSize() === highest, 1500)) {
        result = highest;
        break;
      }
    }
    await sleep(250);
    if (sizeSelect()?.contains(document.activeElement)) document.activeElement.blur(); // no leftover focus border
    restoreView(top);
    return result;
  }

  // Walks the pages and returns the first draft row accepted by `accept`, leaving its page open.
  async function findDraft(accept) {
    await firstPage();
    do {
      const row = jobRows().find((r) => isDraft(r) && accept(r));
      if (row) return row;
    } while (!stopRequested && (await clickPager('next')));
    return null;
  }

  async function countDraftNames() {
    const counts = new Map();
    await findDraft((r) => {
      counts.set(jobName(r), (counts.get(jobName(r)) || 0) + 1);
      return false;
    });
    return counts;
  }

  // Opens one draft and submits it through the site's own preview dialog.
  // Returns null on success, or a message describing why it was not started.
  async function startDraft(row) {
    const name = jobName(row);

    // Empty the editor first, so an enabled button proves that *this* draft has loaded.
    $('gdm-af-request .clear-button')?.click();
    await waitFor(() => !enabled(createButton()), 2000);
    nameCell(row).click();
    if (!(await waitFor(() => enabled(createButton())))) return 'the draft could not be opened or is not valid';
    await sleep(900); // the site validates the job's size shortly after loading it
    if (!enabled(createButton())) return 'the site does not allow this job to be submitted';
    if (stopRequested) return 'stopped';

    createButton().click();
    const dialog = await waitFor(previewDialog);
    if (!dialog) return 'the preview dialog did not open';
    const cancel = async (why) => {
      $('button.cancel', dialog)?.click();
      await waitFor(() => !previewDialog(), 3000);
      return why;
    };

    const confirm = await waitFor(() => {
      const b = $('button.confirm', dialog);
      return enabled(b) && /submit/i.test(b.textContent) ? b : null;
    }, 5000);
    if (!confirm) return cancel('the site rejected the job name or seed');
    if (clean($('.name input', dialog)?.value) !== name) return cancel('a different job was open in the editor');
    if (stopRequested) return cancel('stopped');

    const before = new Set(snackbars());
    confirm.click();
    const outcome = await waitFor(() => {
      const text = snackbars().filter((s) => !before.has(s)).map((s) => clean(s.textContent)).join(' ');
      const error = text.match(/Failed to launch job:?.*?(?=Dismiss|$)/);
      if (error) return { error: error[0] };
      return /successfully launched/i.test(text) || !row.isConnected || !isDraft(row) ? { error: null } : null;
    }, 60_000);
    return outcome ? outcome.error : 'no answer from the site';
  }

  // Shows a pop-up and resolves to true if the user presses Run.
  function confirmRun() {
    return new Promise((resolve) => {
      const cancel = el('button', { type: 'button', className: 'af3h-button af3h-secondary', textContent: 'Cancel' });
      const ok = el('button', { type: 'button', className: 'af3h-button', textContent: 'Run' });
      const dialog = el('dialog', { className: 'af3h-dialog' },
        el('h2', { textContent: 'Start saved jobs?' }),
        el('p', { textContent: 'This will replace the job you have open in the editor. Press Run to continue, or Cancel if you want to save that job first.' }),
        el('div', { className: 'af3h-dialog-buttons' }, cancel, ok));
      cancel.addEventListener('click', () => dialog.close());
      ok.addEventListener('click', () => dialog.close('run'));
      dialog.addEventListener('close', () => { // also fires when Esc is pressed
        dialog.remove();
        resolve(dialog.returnValue === 'run');
      });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  /** @param names  Set of job names to start, or null for every saved draft. */
  async function run(names) {
    if (running || $('.af3h-dialog')) return;
    const startTop = barTop();
    if (enabled(createButton()) && !(await confirmRun())) {
      setStatus(names ? 'Imported jobs were not started. Press “Start saved jobs” when you are ready.' : '');
      return;
    }
    running = true;
    stopRequested = false;
    let started = 0;
    let problem = '';
    let filtered = false;
    let perPage = null;
    const skipped = [];

    try {
      if (names) {
        setStatus(`Waiting for ${names.size} imported job(s) to be saved…`);
        await sleep(8000); // let new drafts reach the list before looking for them
      }
      filtered = await setDraftFilter(true);
      setStatus('Showing as many jobs per page as possible…');
      perPage = await showMostPerPage(); // less paging
      if (!perPage) console.warn('[AF3 helper] could not change the items per page');
      setStatus(perPage ? 'Looking for saved jobs…' : 'Could not change the items per page, so this will take longer.');

      if (names) {
        let counts;
        const deadline = Date.now() + 40_000;
        for (;;) {
          counts = await countDraftNames();
          if (stopRequested || [...names].every((n) => counts.has(n)) || Date.now() > deadline) break;
          await sleep(3000);
        }
        for (const n of [...names]) {
          const count = counts.get(n) || 0;
          if (count === 1) continue;
          names.delete(n);
          skipped.push(`${n}: ${count ? 'several drafts have this name' : 'not found among saved drafts'}`);
        }
      }

      const doNotRetry = new Set();
      let failuresInARow = 0;
      while (!stopRequested) {
        if (perPage && pageSize() !== perPage) await showMostPerPage(); // the site rebuilt its list
        const row = await findDraft((r) => !doNotRetry.has(draftKey(r)) && (!names || names.has(jobName(r))));
        if (!row) break;
        if (remainingJobs() === 0) {
          problem = 'Daily quota used up; the rest stay saved.';
          break;
        }
        const name = jobName(row);
        const key = draftKey(row);
        setStatus(`Starting “${name}”… (${started} started)`);

        const error = await startDraft(row);
        if (error === 'stopped') break;
        if (error) {
          doNotRetry.add(key);
          skipped.push(`${name}: ${error}`);
          if (++failuresInARow >= 3) {
            problem = 'Stopped after 3 failures in a row.';
            break;
          }
          continue;
        }
        started++;
        failuresInARow = 0;
        names?.delete(name);
        // Never submit the same draft twice while the list is still catching up.
        if (!(await waitFor(() => !row.isConnected || !isDraft(row), 25_000))) doNotRetry.add(key);
      }
      if (started) $('gdm-af-request .clear-button')?.click();
    } catch (err) {
      console.error('[AF3 helper]', err);
      problem = `Unexpected error: ${err.message}`;
    } finally {
      if (filtered) await setDraftFilter(false);
      await firstPage();
      const parts = [stopRequested ? 'Stopped.' : '', `${started} job(s) started.`, problem,
        perPage ? '' : 'The items per page could not be changed.'];
      if (skipped.length) parts.push(`Not started: ${skipped.join('; ')}.`);
      running = false;
      setStatus(parts.filter(Boolean).join(' '));
      restoreView(startTop);
    }
  }

  // Remember which jobs an import contains at the moment the user confirms the upload dialog.
  document.addEventListener('click', (e) => {
    const button = e.target.closest?.('gdm-af-upload-dialog button.confirm');
    if (!enabled(button) || !load(AUTOSTART_KEY, true)) return;
    const names = new Set(
      $$('.info .name', button.closest('gdm-af-upload-dialog')).map((n) => clean(n.textContent)).filter(Boolean),
    );
    if (!names.size) return;
    if (running) setStatus('Already starting jobs. Press “Start saved jobs” afterwards for the new import.');
    else setTimeout(() => run(names), 500);
  }, true);

  // ---------- AlphaFold's own metrics at the bottom of a results page ----------
  // Every number here is copied from summary_confidences.json; nothing is calculated.

  const show = (v, digits = 2) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '–' : Number(v).toFixed(digits));
  const yesNo = (v) => (v === null || v === undefined ? '–' : Number(v) ? 'Yes' : 'No');

  function card(label, value, help) {
    return el('div', { className: 'af3h-card', title: help },
      el('div', { className: 'af3h-card-label', textContent: label }),
      el('div', { className: 'af3h-card-value', textContent: value }));
  }

  function dataTable(head, rows) {
    return el('div', { className: 'af3h-table-wrap' }, el('table', { className: 'af3h-table' },
      el('thead', {}, el('tr', {}, ...head.map(([text, title = '']) => el('th', { textContent: text, title })))),
      el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((text) => el('td', { textContent: text })))))));
  }

  // Chain names in file order, which is the order the summary uses. Ligands and ions get their code: "B (ZN)".
  function chainNames(cif) {
    const columns = [];
    const chains = new Map(); // chain -> residue codes; polymers have several or a sequence number
    for (const line of cif.split('\n')) {
      if (line.startsWith('_atom_site.')) columns.push(line.trim().slice('_atom_site.'.length));
      else if (columns.length && (line.startsWith('ATOM') || line.startsWith('HETATM'))) {
        const f = line.trim().split(/\s+/);
        const id = f[columns.indexOf('label_asym_id')];
        if (!chains.has(id)) chains.set(id, line.startsWith('HETATM') ? f[columns.indexOf('label_comp_id')] : '');
        else if (line.startsWith('ATOM')) chains.set(id, '');
      }
    }
    return [...chains].map(([id, code]) => (code ? `${id} (${code})` : id));
  }

  async function fillMetrics(section, base, shown) {
    const body = el('div', { textContent: 'Loading…' });
    section.replaceChildren(el('h1', { textContent: 'AlphaFold metrics' }), body);
    const readSummary = async (model) =>
      JSON.parse((await getText(`${base}/${model}/summary_confidences.json`)).replace(/\bNaN\b/g, 'null'));
    try {
      const [summary, names] = await Promise.all([
        readSummary(shown),
        getText(`${base}/${shown}/model.cif`).then(chainNames).catch(() => []),
      ]);
      const count = summary.chain_ptm?.length || summary.chain_iptm?.length || 0;
      const chain = (i) => (names.length === count ? names[i] : `Chain ${i + 1}`);

      const content = [el('div', { className: 'af3h-cards' },
        card('Ranking score', show(summary.ranking_score), 'What AlphaFold uses to order its five models. Higher is better.'),
        card('pTM', show(summary.ptm), 'Confidence in the overall structure, 0 to 1.'),
        card('ipTM', show(summary.iptm), 'Confidence in how the chains sit relative to each other, 0 to 1. Not defined for a single chain.'),
        card('Fraction disordered', show(summary.fraction_disordered), 'Share of the structure that is predicted to be disordered, 0 to 1.'),
        card('Has clash', yesNo(summary.has_clash), 'Whether AlphaFold flags a significant number of clashing atoms. It gives only yes or no, not a count.'),
        card('Recycles', show(summary.num_recycles, 0), 'How many times the network refined its prediction.'),
      )];

      if (count) {
        content.push(el('h2', { textContent: 'Per chain' }), dataTable(
          [['Chain'], ['pTM', 'Confidence in the structure of this chain alone'], ['ipTM', "Average confidence in this chain's interfaces with all other chains"]],
          Array.from({ length: count }, (_, i) => [chain(i), show(summary.chain_ptm?.[i]), show(summary.chain_iptm?.[i])]),
        ));
      }
      if (count > 1) {
        const pairs = [];
        for (let i = 0; i < count; i++) for (let j = i + 1; j < count; j++) {
          pairs.push([`${chain(i)} – ${chain(j)}`, show(summary.chain_pair_iptm?.[i]?.[j]),
            show(summary.chain_pair_pae_min?.[i]?.[j]), show(summary.chain_pair_pae_min?.[j]?.[i])]);
        }
        content.push(el('h2', { textContent: 'Per pair of chains' }), dataTable(
          [['Chains'], ['ipTM', 'Confidence in the interface between these two chains'],
            ['Min PAE, first → second (Å)', 'Lowest predicted aligned error between the two chains. Low values suggest that they interact.'],
            ['Min PAE, second → first (Å)', 'The same in the other direction; AlphaFold reports both']], pairs));
      }

      const models = await Promise.all([0, 1, 2, 3, 4].map((i) => (i === shown ? summary : readSummary(i).catch(() => null))));
      content.push(el('h2', { textContent: 'All five models' }), dataTable(
        [['Model'], ['Ranking score'], ['pTM'], ['ipTM'], ['Fraction disordered'], ['Has clash']],
        models.map((m, i) => [`${i + 1}${i === shown ? ' (shown above)' : ''}${m ? '' : ' – could not load'}`,
          show(m?.ranking_score), show(m?.ptm), show(m?.iptm), show(m?.fraction_disordered), yesNo(m?.has_clash)]),
      ));
      body.replaceChildren(...content);
    } catch (err) {
      console.warn('[AF3 helper] could not load metrics', err);
      const retry = el('button', { type: 'button', className: 'af3h-button', textContent: 'Try again' });
      retry.addEventListener('click', () => fillMetrics(section, base, shown));
      body.replaceChildren(el('p', { textContent: `Could not load the metrics: ${err.message}` }), retry);
    }
  }

  function renderMetricsPage() {
    const m = location.pathname.match(/^\/(fold|example)\/([\w-]+)(?:\/(\d+))?/);
    const viewer = m && $('gdm-af-fold-viewer');
    if (!viewer || $('mat-spinner', viewer)) return; // not a results page, or still loading
    const key = `${m[1]}/${m[2]}/${m[3] || 0}`;
    const old = $('.af3h-page');
    if (old?.dataset.key === key) return;
    old?.remove();
    const section = el('section', { className: 'af3h-page' });
    section.dataset.key = key;
    viewer.parentElement.append(section);
    fillMetrics(section, `${resultHost(m[1])}/${m[2]}`, Number(m[3] || 0));
  }

  // ---------- control bar ----------

  let panel = null;

  function buildPanel() {
    const auto = el('input', { type: 'checkbox', checked: load(AUTOSTART_KEY, true) });
    auto.addEventListener('change', () => save(AUTOSTART_KEY, auto.checked));
    const start = el('button', { type: 'button', className: 'af3h-button' });
    start.addEventListener('click', () => {
      if (running) {
        stopRequested = true;
        setStatus('Stopping…');
      } else {
        run(null);
      }
    });
    const message = el('span', { className: 'af3h-status' });
    message.setAttribute('role', 'status');
    const root = el('div', { className: 'af3h-panel' }, start,
      el('label', { title: 'Submits jobs right after you import a JSON file. Uses your daily quota.' }, auto, ' Auto-start imported jobs'),
      message);
    return { root, start, message };
  }

  function renderPanel() {
    const history = $('gdm-af-history');
    if (!history) return;
    panel ||= buildPanel();
    if (panel.root.nextElementSibling !== history) history.before(panel.root);
    const label = running ? 'Stop' : 'Start saved jobs';
    if (panel.start.textContent !== label) panel.start.textContent = label;
    if (panel.message.textContent !== status) panel.message.textContent = status;
  }

  document.head.append(el('style', { textContent: `
    .af3h-panel { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; margin: 16px 0 8px; font-size: 14px; }
    .af3h-panel label { cursor: pointer; }
    .af3h-button { font: inherit; font-weight: 500; padding: 7px 16px; border: 0; border-radius: 18px; background: #0b57d0; color: #fff; cursor: pointer; }
    .af3h-button:hover { background: #0842a0; }
    .af3h-secondary { background: transparent; color: #0b57d0; }
    .af3h-secondary:hover { background: #e8f0fe; }
    .af3h-dialog { max-width: 420px; padding: 24px; border: 0; border-radius: 28px; background: #fff; color: #1f1f1f; font-size: 14px; line-height: 20px; box-shadow: 0 8px 28px rgba(0, 0, 0, .3); }
    .af3h-dialog::backdrop { background: rgba(0, 0, 0, .4); }
    .af3h-dialog h2 { margin: 0 0 12px; font-size: 22px; font-weight: 400; line-height: 28px; }
    .af3h-dialog p { margin: 0 0 20px; }
    .af3h-dialog-buttons { display: flex; justify-content: flex-end; gap: 8px; }
    .af3h-status { flex: 1 1 260px; }
    .af3h-contents { width: 230px; }
    .af3h-metrics { width: 250px; }
    gdm-af-history .mat-column-date { width: 125px !important; white-space: nowrap; }
    .af3h-nucleic { background: #d7e3ff; }
    .af3h-ligand { background: #ffe0c2; }
    .af3h-ion { background: #e6dcfa; }
    .af3h-mod { background: #d3efe9; }
    .af3h-symbol { display: inline-flex; align-items: center; gap: 3px; font-size: 12px; white-space: nowrap; }
    .af3h-mark { display: inline-block; box-sizing: border-box; min-width: 20px; height: 20px; font-size: 11px; font-weight: 700; line-height: 20px; text-align: center; }
    .af3h-circle { border-radius: 50%; }
    .af3h-square { padding: 0 4px; border-radius: 4px; }
    .af3h-pill { padding: 0 7px; border-radius: 10px; }
    .af3h-hexagon { min-width: 26px; padding: 0 5px; clip-path: polygon(22% 0, 78% 0, 100% 50%, 78% 100%, 22% 100%, 0 50%); }
    .af3h-triangle { width: 24px; padding-top: 7px; line-height: 13px; clip-path: polygon(50% 0, 100% 100%, 0 100%); }
    .af3h-scores { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
    .af3h-error { flex-basis: 100%; font-size: 11px; line-height: 14px; }
    .af3h-retry { font: inherit; font-size: 12px; padding: 0 8px; border: 1px solid currentColor; border-radius: 10px; background: none; color: inherit; cursor: pointer; }
    .af3h-badge { padding: 1px 8px; border-radius: 10px; font-size: 12px; line-height: 18px; white-space: nowrap; color: #1f1f1f; }
    .af3h-vhigh { background: #0053d6; color: #fff; }
    .af3h-high { background: #65cbf3; }
    .af3h-low { background: #ffdb13; }
    .af3h-vlow { background: #ff7d45; }
    .af3h-good { background: #b7e4c0; }
    .af3h-mid { background: #fde293; }
    .af3h-bad { background: #f6c0bb; }
    .af3h-none { background: #e3e3e3; }
    .af3h-page { margin: 32px 0 60px; font-size: 14px; line-height: 20px; }
    .af3h-page h2 { margin: 28px 0 10px; font-size: 18px; font-weight: 500; }
    .af3h-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
    .af3h-card { padding: 10px 14px; border: 1px solid rgba(128, 128, 128, .4); border-radius: 8px; }
    .af3h-card-value { font-size: 20px; line-height: 28px; }
    .af3h-card-label { font-size: 12px; line-height: 16px; opacity: .8; }
    .af3h-table-wrap { overflow-x: auto; }
    .af3h-table { border-collapse: collapse; }
    .af3h-table th, .af3h-table td { padding: 6px 20px 6px 0; border-bottom: 1px solid rgba(128, 128, 128, .3); text-align: left; white-space: nowrap; }
  ` }));

  // ---------- keep up with the single-page app ----------

  let scheduled = false;
  function refresh() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      renderPanel();
      renderScores();
      renderMetricsPage();
    }, 150);
  }

  new MutationObserver(refresh).observe(document.body, { childList: true, subtree: true });
  refresh();
})();
