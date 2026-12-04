// Writes docs/db-schema.html: a searchable, self-contained view of the live database schema
// (schemas, tables, columns, keys, foreign keys, checks, indexes). Read-only; no row data.
//   node tools/db/schema-doc.mjs                    # DATABASE_URL_MIGRATOR from .env
//   node tools/db/schema-doc.mjs postgres://...     # any database
// Re-run after migrations to refresh the page.
import { createRequire } from 'node:module';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ENV_PATH, ROOT, parseEnv } from './env.mjs';

const require = createRequire(resolve(ROOT, 'apps/api/package.json'));
const pg = require('pg');

const env = existsSync(ENV_PATH) ? parseEnv(readFileSync(ENV_PATH, 'utf8')) : {};
const url = process.argv[2] ?? process.env.DATABASE_URL_MIGRATOR ?? env.DATABASE_URL_MIGRATOR;
if (!url) {
  console.error('No database URL: pass one or set DATABASE_URL_MIGRATOR in .env');
  process.exit(1);
}
const OUT = resolve(ROOT, 'docs/db-schema.html');
// Library-owned schemas: pg-boss's job queue and the migration bookkeeping.
const HIDDEN = ['pg_catalog', 'information_schema', 'pg_toast', 'pgboss', 'migrations'];

const client = new pg.Client({ connectionString: url });
await client.connect();
const q = async (text) => (await client.query(text, [HIDDEN])).rows;

const tables = await q(`
  select c.oid, n.nspname as schema, c.relname as name, obj_description(c.oid, 'pg_class') as comment
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p') and not (n.nspname = any($1)) and n.nspname not like 'pg_temp%'
  order by 2, 3`);
const columns = await q(`
  select a.attrelid as oid, a.attnum, a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as not_null,
         pg_get_expr(d.adbin, d.adrelid) as default, col_description(a.attrelid, a.attnum) as comment
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where a.attnum > 0 and not a.attisdropped and c.relkind in ('r', 'p') and not (n.nspname = any($1))
  order by a.attrelid, a.attnum`);
const constraints = await q(`
  select con.conrelid as oid, con.contype as type, con.conname as name, pg_get_constraintdef(con.oid) as def, con.conkey as cols,
         fn.nspname as ref_schema, fc.relname as ref_table
  from pg_constraint con
  join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
  left join pg_class fc on fc.oid = con.confrelid left join pg_namespace fn on fn.oid = fc.relnamespace
  where con.contype in ('p', 'f', 'u', 'c', 'x') and not (n.nspname = any($1))
  order by con.conrelid, con.contype, con.conname`);
const indexes = await q(`
  select i.indrelid as oid, ic.relname as name, pg_get_indexdef(i.indexrelid) as def
  from pg_index i
  join pg_class ic on ic.oid = i.indexrelid join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
  where not (n.nspname = any($1)) and not exists (select 1 from pg_constraint con where con.conindid = i.indexrelid)
  order by i.indrelid, ic.relname`);
const triggers = await q(`
  select t.tgrelid as oid, t.tgname as name
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
  where not t.tgisinternal and not (n.nspname = any($1)) order by 1, 2`);
const [{ version }] = (await client.query(`select max(version) as version from migrations.applied`)).rows;
await client.end();

const byOid = (rows) => rows.reduce((m, r) => m.set(r.oid, [...(m.get(r.oid) ?? []), r]), new Map());
const colsOf = byOid(columns);
const consOf = byOid(constraints);
const idxOf = byOid(indexes);
const trgOf = byOid(triggers);

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
const anchor = (schema, name) => `t-${schema}-${name}`;
const referencedBy = new Map();
for (const c of constraints.filter((c) => c.type === 'f')) {
  const t = tables.find((t) => t.oid === c.oid);
  const key = `${c.ref_schema}.${c.ref_table}`;
  referencedBy.set(key, [...(referencedBy.get(key) ?? []), `${t.schema}.${t.name}`]);
}

function tableHtml(t) {
  const cols = colsOf.get(t.oid) ?? [];
  const cons = consOf.get(t.oid) ?? [];
  const nameOf = (attnum) => cols.find((c) => c.attnum === attnum)?.name;
  const pk = new Set(cons.filter((c) => c.type === 'p').flatMap((c) => c.cols.map(nameOf)));
  const fkOf = new Map();
  for (const c of cons.filter((c) => c.type === 'f' && c.cols.length === 1)) fkOf.set(nameOf(c.cols[0]), c);
  const uniq = new Set(cons.filter((c) => c.type === 'u' && c.cols.length === 1).map((c) => nameOf(c.cols[0])));

  const rows = cols
    .map((c) => {
      const fk = fkOf.get(c.name);
      const badges = [
        pk.has(c.name) ? '<span class="b pk">PK</span>' : '',
        fk ? `<a class="b fk" href="#${anchor(fk.ref_schema, fk.ref_table)}">FK → ${esc(fk.ref_schema)}.${esc(fk.ref_table)}</a>` : '',
        uniq.has(c.name) ? '<span class="b uq">unique</span>' : '',
      ].join('');
      return `<tr><td class="cn">${esc(c.name)}</td><td class="ty">${esc(c.type)}</td><td>${c.not_null ? '' : '<span class="null">null</span>'}</td>
        <td class="df">${esc(c.default)}</td><td>${badges}${c.comment ? `<div class="cm">${esc(c.comment)}</div>` : ''}</td></tr>`;
    })
    .join('');
  const extra = [
    ...cons.filter((c) => c.type === 'c').map((c) => `<li><span class="k">check</span> ${esc(c.def)}</li>`),
    ...cons.filter((c) => c.type === 'u' && c.cols.length > 1).map((c) => `<li><span class="k">unique</span> ${esc(c.def)}</li>`),
    ...cons.filter((c) => c.type === 'x').map((c) => `<li><span class="k">exclusion</span> ${esc(c.def)}</li>`),
    ...cons.filter((c) => c.type === 'f' && c.cols.length > 1).map((c) => `<li><span class="k">foreign key</span> ${esc(c.def)}</li>`),
    ...(idxOf.get(t.oid) ?? []).map((i) => `<li><span class="k">index</span> ${esc(i.def.replace(/^CREATE /, '').replace(/ ON [\w."]+ USING btree/, ''))}</li>`),
    ...(trgOf.get(t.oid) ?? []).map((g) => `<li><span class="k">trigger</span> ${esc(g.name)}</li>`),
  ];
  const refs = referencedBy.get(`${t.schema}.${t.name}`) ?? [];
  const refHtml = refs.length
    ? `<div class="refs">Referenced by: ${[...new Set(refs)].map((r) => `<a href="#${anchor(...r.split('.'))}">${esc(r)}</a>`).join(', ')}</div>`
    : '';
  const search = [t.schema, t.name, ...cols.map((c) => c.name)].join(' ').toLowerCase();
  return `<section class="table" id="${anchor(t.schema, t.name)}" data-search="${esc(search)}">
    <h3><span class="sch">${esc(t.schema)}.</span>${esc(t.name)} <span class="count">${cols.length} columns</span></h3>
    ${t.comment ? `<p class="tc">${esc(t.comment)}</p>` : ''}
    <table><thead><tr><th>Column</th><th>Type</th><th></th><th>Default</th><th>Keys / notes</th></tr></thead><tbody>${rows}</tbody></table>
    ${extra.length ? `<details><summary>Constraints, indexes, triggers (${extra.length})</summary><ul>${extra.join('')}</ul></details>` : ''}
    ${refHtml}
  </section>`;
}

const schemas = [...new Set(tables.map((t) => t.schema))];
const nav = schemas
  .map((s) => {
    const ts = tables.filter((t) => t.schema === s);
    return `<div class="ns" data-schema="${esc(s)}"><div class="nsh">${esc(s)} <span>${ts.length}</span></div>${ts
      .map((t) => `<a href="#${anchor(s, t.name)}" data-search="${esc(`${s} ${t.name}`)}">${esc(t.name)}</a>`)
      .join('')}</div>`;
  })
  .join('');
const body = schemas.map((s) => `<h2 id="s-${esc(s)}">${esc(s)}</h2>${tables.filter((t) => t.schema === s).map(tableHtml).join('')}`).join('');
const fkCount = constraints.filter((c) => c.type === 'f').length;

const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trust Drive: database schema</title>
<style>
  :root { --bg:#f7f8fa; --card:#fff; --ink:#1b1f24; --mut:#5d6672; --line:#e3e6ea; --acc:#0b6e4f; --fk:#1c5bb8; }
  @media (prefers-color-scheme: dark) { :root { --bg:#111418; --card:#1a1e24; --ink:#e6e8eb; --mut:#9aa3ad; --line:#2a3038; --acc:#4cc38a; --fk:#7aa7ff; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; color:var(--ink); background:var(--bg); display:grid; grid-template-columns:270px 1fr; height:100vh; }
  aside { border-right:1px solid var(--line); overflow:auto; padding:14px 12px; background:var(--card); }
  main { overflow:auto; padding:20px 28px 80px; }
  h1 { font-size:18px; margin:0 0 4px; } .meta { color:var(--mut); font-size:12px; margin-bottom:12px; }
  input { width:100%; padding:8px 10px; border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--ink); font:inherit; margin-bottom:10px; }
  .nsh { font-weight:600; margin:10px 0 2px; text-transform:uppercase; font-size:11px; letter-spacing:.06em; color:var(--mut); } .nsh span { font-weight:400; }
  aside a { display:block; padding:2px 6px; border-radius:5px; color:var(--ink); text-decoration:none; font-size:13px; } aside a:hover { background:var(--bg); }
  h2 { font-size:15px; text-transform:uppercase; letter-spacing:.06em; color:var(--acc); margin:28px 0 8px; border-bottom:2px solid var(--acc); padding-bottom:4px; }
  .table { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 14px; margin:0 0 14px; scroll-margin-top:12px; }
  .table:target { outline:2px solid var(--acc); }
  h3 { margin:0 0 6px; font-size:15px; font-family:ui-monospace,Consolas,monospace; } .sch { color:var(--mut); font-weight:400; } .count { font:12px system-ui; color:var(--mut); margin-left:6px; }
  .tc, .cm { color:var(--mut); font-size:12.5px; margin:0 0 6px; } .cm { margin:2px 0 0; }
  table { width:100%; border-collapse:collapse; font-size:13px; } th { text-align:left; font-weight:600; color:var(--mut); font-size:12px; border-bottom:1px solid var(--line); padding:4px 6px; }
  td { border-bottom:1px solid var(--line); padding:4px 6px; vertical-align:top; } tr:last-child td { border-bottom:0; }
  .cn { font-family:ui-monospace,Consolas,monospace; font-weight:600; white-space:nowrap; } .ty { font-family:ui-monospace,Consolas,monospace; color:var(--mut); white-space:nowrap; }
  .df { font-family:ui-monospace,Consolas,monospace; font-size:12px; color:var(--mut); max-width:260px; overflow-wrap:anywhere; }
  .null { font-size:11px; color:var(--mut); border:1px dashed var(--line); border-radius:4px; padding:0 4px; }
  .b { display:inline-block; font-size:11px; border-radius:4px; padding:0 5px; margin:0 4px 2px 0; text-decoration:none; }
  .pk { background:#f2c94c33; color:#9a6b00; border:1px solid #f2c94c88; } .fk { background:#1c5bb81a; color:var(--fk); border:1px solid #1c5bb855; } .uq { background:#0b6e4f1a; color:var(--acc); border:1px solid #0b6e4f55; }
  details { margin-top:8px; font-size:12.5px; } summary { cursor:pointer; color:var(--mut); } ul { margin:6px 0 0; padding-left:18px; font-family:ui-monospace,Consolas,monospace; font-size:12px; overflow-wrap:anywhere; }
  .k { font-family:system-ui; color:var(--acc); font-weight:600; margin-right:4px; }
  .refs { margin-top:8px; font-size:12.5px; color:var(--mut); } .refs a { color:var(--fk); }
  .hidden { display:none !important; }
  @media (max-width: 800px) { body { grid-template-columns:1fr; height:auto; } aside { max-height:40vh; } }
</style></head>
<body>
<aside>
  <h1>Trust Drive DB</h1>
  <div class="meta">${tables.length} tables · ${schemas.length} schemas · ${fkCount} foreign keys<br>Latest migration: ${esc(version)}<br>Generated ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))} UTC</div>
  <input id="q" type="search" placeholder="Filter tables or columns…" autocomplete="off">
  <nav>${nav}</nav>
</aside>
<main>${body}</main>
<script>
  const q = document.getElementById('q');
  q.addEventListener('input', () => {
    const v = q.value.trim().toLowerCase();
    document.querySelectorAll('section.table').forEach((s) => s.classList.toggle('hidden', !!v && !s.dataset.search.includes(v)));
    document.querySelectorAll('aside a').forEach((a) => {
      const sec = document.getElementById(a.getAttribute('href').slice(1));
      a.classList.toggle('hidden', !!v && sec.classList.contains('hidden'));
    });
    document.querySelectorAll('.ns').forEach((n) => n.classList.toggle('hidden', !!v && !n.querySelector('a:not(.hidden)')));
    document.querySelectorAll('main h2').forEach((h) => {
      const schema = h.id.slice(2);
      h.classList.toggle('hidden', !!v && !document.querySelector('section.table[id^="t-' + schema + '-"]:not(.hidden)'));
    });
  });
</script>
</body></html>`;
writeFileSync(OUT, html);
console.log(`Wrote ${OUT}: ${tables.length} tables in ${schemas.length} schemas (${fkCount} foreign keys), up to ${version}`);
