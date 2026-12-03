'use strict';
// Käyttäjien ja roolien vienti Exceliin (Hallinta → Käyttäjät → Lataa Excel). Esimerkiksi tunnusten
// perustamiseen toiseen ympäristöön käsin. Mukana ei ole salasanoja, todennussovelluksia eikä kirjauksia.
const ExcelJS = require('exceljs');

const SCOPE = { none: 'Ei', own: 'Omat', projects: 'Omat hankkeet', all: 'Kaikki' };
const METHOD = { local: 'Salasana + todennussovellus', entra: 'Microsoft (Entra ID)' };

function sheet(wb, name, columns, rows) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = columns.map(([header, key, width]) => ({ header, key, width }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6EDF5' } };
  // Tekstisolut: arvoja ei tulkita kaavoiksi
  for (const r of rows) ws.addRow(r);
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  return ws;
}

/**
 * users: [{ name, email, role, auth_method, active, mfa_enabled, last_login_at, created_at, project_names: [] }]
 * roles: [{ key, label, description, recorder_role, foundation, active, permissions, users }]
 * fields: permissions.PERMISSION_FIELDS
 */
function buildUsersWorkbook({ users, roles, fields, exportedAt }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Kohtaamisten raportointi';
  const roleLabel = Object.fromEntries(roles.map(r => [r.key, r.label]));
  sheet(wb, 'Käyttäjät', [
    ['Nimi', 'name', 28], ['Sähköposti', 'email', 34], ['Rooli', 'role', 24], ['Roolin tunniste', 'role_key', 18],
    ['Kirjautumistapa', 'method', 28], ['Hankkeet', 'projects', 48], ['Käytössä', 'active', 10],
    ['Todennussovellus käytössä', 'mfa', 14], ['Viimeksi kirjautunut', 'last_login', 20], ['Luotu', 'created', 20],
  ], users.map(u => ({
    name: u.name, email: u.email, role: roleLabel[u.role] || u.role, role_key: u.role,
    method: METHOD[u.auth_method] || u.auth_method, projects: u.role === 'admin' ? 'Kaikki' : (u.project_names || []).join(', '),
    active: u.active ? 'Kyllä' : 'Ei', mfa: u.auth_method === 'entra' ? '–' : (u.mfa_enabled ? 'Kyllä' : 'Ei'),
    last_login: u.last_login_at ? String(u.last_login_at).slice(0, 16) : '', created: u.created_at ? String(u.created_at).slice(0, 16) : '',
  })));
  sheet(wb, 'Roolit', [
    ['Rooli', 'label', 26], ['Tunniste', 'key', 18], ['Kuvaus', 'description', 40], ['Kirjauksiin tallentuva rooli', 'recorder', 40],
    ['Säätiön työntekijä', 'foundation', 12], ['Käytössä', 'active', 10], ['Käyttäjiä', 'users', 10],
    ...fields.map(f => [f.label, f.key, f.type === 'bool' ? 14 : 16]),
  ], roles.map(r => ({
    label: r.label, key: r.key, description: r.description || '', recorder: r.recorder_role || '',
    foundation: r.foundation ? 'Kyllä' : 'Ei', active: r.active ? 'Kyllä' : 'Ei', users: r.users ?? '',
    ...Object.fromEntries(fields.map(f => [f.key, f.type === 'bool' ? (r.permissions[f.key] ? 'Kyllä' : 'Ei') : (SCOPE[r.permissions[f.key]] || r.permissions[f.key])])),
  })));
  const info = wb.addWorksheet('Tietoa');
  info.columns = [{ width: 110 }];
  [`Viety ${exportedAt}.`,
   'Sisältää henkilötietoja (nimet ja sähköpostiosoitteet). Säilytä vain niin kauan kuin tarvitset, älä lähetä sähköpostilla, ja poista käytön jälkeen.',
   'Salasanat, todennussovellukset ja kirjaukset eivät ole mukana. Uudessa ympäristössä salasanakäyttäjä saa kutsulinkin ja asettaa salasanan itse.',
   'Roolin tunniste kertoo, mikä rooli valitaan uudessa ympäristössä (Hallinta → Käyttäjät → Rooli). Jos roolia ei ole, luo se ensin Roolit-välilehden oikeuksilla.',
  ].forEach(t => info.addRow([t]));
  return wb;
}

module.exports = { buildUsersWorkbook };
