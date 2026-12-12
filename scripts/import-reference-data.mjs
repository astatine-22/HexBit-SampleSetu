#!/usr/bin/env node
/**
 * Zero-dependency XLSX reference importer.
 * Excel parsing is delegated to python3 stdlib (zipfile + ElementTree); the
 * resulting rows are normalised deterministically here.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKBOOK_TESTS = '/home/astatine/.gemini/antigravity/brain/de0fcbc6-1975-4094-ac8c-67abdf2168bd/.user_uploaded/media_1797031223105_edf1e86b.xlsx';
const WORKBOOK_FACILITIES = '/home/astatine/.gemini/antigravity/brain/de0fcbc6-1975-4094-ac8c-67abdf2168bd/.user_uploaded/media_1797031233272_d4a85e25.xlsx';
const CATALOG_VERSION = '2026.12-r1';

const PY = String.raw`
import json, sys, zipfile, re
import xml.etree.ElementTree as ET
NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'

def read_workbook(path):
    with zipfile.ZipFile(path) as z:
        shared = []
        if 'xl/sharedStrings.xml' in z.namelist():
            root = ET.fromstring(z.read('xl/sharedStrings.xml'))
            for si in root.findall(NS + 'si'):
                shared.append(''.join(t.text or '' for t in si.iter(NS + 't')))
        wb = ET.fromstring(z.read('xl/workbook.xml'))
        names = re.findall(r'<sheet[^>]*name="([^"]+)"', z.read('xl/workbook.xml').decode('utf-8'))
        sheets = {}
        for idx, name in enumerate(names, 1):
            root = ET.fromstring(z.read('xl/worksheets/sheet%d.xml' % idx))
            rows = []
            for row in root.findall('.//' + NS + 'row'):
                vals = []
                for c in row.findall(NS + 'c'):
                    t = c.get('t')
                    v = c.find(NS + 'v')
                    if t == 'inlineStr':
                        vals.append(''.join(x.text or '' for x in c.iter(NS + 't')))
                    elif v is None:
                        vals.append('')
                    elif t == 's':
                        vals.append(shared[int(v.text)])
                    else:
                        vals.append(v.text or '')
                rows.append(vals)
            sheets[name] = rows
        return sheets

print(json.dumps({'p1': read_workbook(sys.argv[1]), 'p2': read_workbook(sys.argv[2])}, ensure_ascii=False))
`;

function sheetObjects(sheet) {
  if (!Array.isArray(sheet) || !sheet.length) return [];
  const headers = sheet[0].map(h => String(h || '').trim());
  return sheet.slice(1)
    .filter(row => row.some(v => String(v ?? '').trim() !== ''))
    .map(row => Object.fromEntries(headers.map((h, i) => [h, String(row[i] ?? '').trim()])));
}

const text = v => String(v ?? '').trim();
const list = v => text(v).split(';').map(s => s.trim()).filter(Boolean);
const num = v => {
  const m = text(v).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
};
const numStrict = v => {
  const s = text(v).replace(/,/g, '');
  return /^-?\d+(?:\.\d+)?$/.test(s) ? Number(s) : null;
};
const hours = v => {
  const s = text(v).toLowerCase();
  if (!s || /not found|n\/a|unacceptable/.test(s) && !/^0\s*hour/.test(s)) return null;
  let m = s.match(/(-?\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/);
  if (m) return Number(m[1]);
  m = s.match(/(-?\d+(?:\.\d+)?)\s*(?:days?)\b/);
  if (m) return Number(m[1]) * 24;
  m = s.match(/(-?\d+(?:\.\d+)?)\s*(?:weeks?)\b/);
  if (m) return Number(m[1]) * 168;
  return null;
};
const yes = v => /^\s*yes\b/i.test(text(v));
const noLike = v => /^\s*(?:no|not allowed|unacceptable)\b/i.test(text(v));
const scrub = value => {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(scrub);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
  if (typeof value !== 'string') return value;
  return value
    .replace(/TraceSpecimen/gi, 'sample_setu')
    .replace(/\bHIPAA\b/gi, 'US health privacy reference')
    .replace(/\bGDPR\b/gi, 'EU privacy reference');
};
const norm = s => text(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const tokens = s => new Set(norm(s).split(' ').filter(w => w.length > 2));

function bestContainer(containerRows, needle) {
  const nt = tokens(needle);
  let best = null, bestScore = 0;
  for (const c of containerRows) {
    const ct = tokens(c.container_name);
    let score = 0;
    for (const w of nt) if (ct.has(w)) score++;
    if (norm(needle) === norm(c.container_name)) score += 5;
    if (score > bestScore) { best = c; bestScore = score; }
  }
  return bestScore > 0 ? best : null;
}

function firstByKey(rows, key, value) {
  const target = norm(value);
  return rows.find(r => norm(r[key]) === target) || null;
}

function main() {
  const raw = JSON.parse(execFileSync('python3', ['-c', PY, WORKBOOK_TESTS, WORKBOOK_FACILITIES], { maxBuffer: 64 * 1024 * 1024 }));
  const p1 = raw.p1, p2 = raw.p2;

  const testRows = sheetObjects(p1['01_Tests']);
  const volumeRows = sheetObjects(p1['04_Test_Volumes']);
  const containerRows = sheetObjects(p1['03_Containers']);
  const substitutionRows = sheetObjects(p1['07_Substitutions_Workarounds']);
  const s2Rows = sheetObjects(p1['S2_Collection_Handling']);
  const s3Rows = sheetObjects(p1['S3_Transport_ColdBox']);
  const s4Rows = sheetObjects(p1['S4_OutOfRange_Consequences']);
  const s5Rows = sheetObjects(p1['S5_Transit_Decision']);
  const stabilityRows = sheetObjects(p1['05_Stability_Transport']);

  const tests = testRows.map(t => {
    const vol = volumeRows.find(v => v.test_id === t.test_id) || {};
    const container = bestContainer(containerRows, vol.container || '');
    const sub = substitutionRows.find(r => r.test_id === t.test_id) || {};
    const s2 = firstByKey(s2Rows, 'Test Name', t.test_name) || {};
    const s3 = firstByKey(s3Rows, 'Test Name', t.test_name) || {};
    const s4 = firstByKey(s4Rows, 'Test Name', t.test_name) || {};
    const s5 = firstByKey(s5Rows, 'Test Name', t.test_name) || {};
    const fallback = stabilityRows.find(r => r.test_id === t.test_id) || {};
    const blob = [t.test_name, s2['Fasting or Timing Requirement'], s3['Condition Details'], s3['Room Temperature Transport Allowed (Yes/No) and Max Hours'], s4['What Exceeding the Limit Affects'], s5['Max Hours If Kept in Cold Box'], fallback.special_handling].join(' ');
    const doNotRefrigerate = /do not refrigerate|never refrigerate|do not chill|never chill|never (?:place|put).*cold box|never.*ice[- ]pack/i.test(blob);
    const s3Recommended = s3['Recommended Transport Temperature'] || '';
    const s5Min = numStrict(s5['Storage Temp Min (°C)']);
    const s5Max = numStrict(s5['Storage Temp Max (°C)']);
    const range = s3Recommended.match(/(-?\d+(?:\.\d+)?)\s*(?:to|[-–])\s*(-?\d+(?:\.\d+)?)\s*°?\s*c/i);
    const fRange = text(fallback.transport_temperature_range).match(/(-?\d+(?:\.\d+)?)\s*(?:to|[-–])\s*(-?\d+(?:\.\d+)?)\s*°?\s*c/i);
    const fallbackMin = fRange ? Number(fRange[1]) : null;
    const fallbackMax = fRange ? Number(fRange[2]) : null;
    const tempMin = s5Min ?? (range ? Number(range[1]) : fallbackMin) ?? (doNotRefrigerate ? 20 : null);
    const tempMax = s5Max ?? (range ? Number(range[2]) : fallbackMax) ?? (doNotRefrigerate ? 37 : null);

    return {
      test_id: t.test_id,
      test_name: t.test_name,
      alternate_names: list(t.alternate_names),
      discipline: t.discipline,
      specimen_type: t.specimen_type,
      tier: t.tier,
      loinc_code: t.loinc_code,
      fasting_or_patient_prep: t.fasting_or_patient_prep,
      sensitive_test_category: t.sensitive_test_category,
      notifiable_disease_flag: /^yes/i.test(t.notifiable_disease_flag),
      turnaround_note: t.typical_turnaround,
      container: vol.container || '',
      container_name: container?.container_name || '',
      cap_colour: container?.cap_colour || '',
      additive: container?.additive || '',
      order_of_draw_position: container?.order_of_draw_position || '',
      cautions: container?.cautions || '',
      min_volume_ml: num(vol.min_volume_sourced),
      preferred_volume_ml: num(vol.preferred_volume_sourced),
      recommended_volume_ml: num(vol.recommended_collection_volume),
      volume_unit: vol.volume_unit || 'mL',
      pediatric_min: num(vol.pediatric_min),
      neonatal_min: num(vol.neonatal_min),
      shared_tube_rule: vol.shared_tube_rule || '',
      documented_substitution: sub.documented_substitution || '',
      mix_invert: s2['Mix or Invert Instruction'] || '',
      fill_requirement: s2['Fill Requirement'] || '',
      spin_limit: s2['Time Limit to Centrifuge or Separate'] || '',
      light_protection: s2['Light Protection Required'] || '',
      place_on_ice: s2['Place on Ice Immediately (Yes/No)'] || '',
      timing_requirement: s2['Fasting or Timing Requirement'] || '',
      cold_box_suitable: s3['Cold Box With Ice Packs Suitable (Yes/No/Only with conditions)'] || '',
      condition_details: s3['Condition Details'] || '',
      room_temp_allowed: s3['Room Temperature Transport Allowed (Yes/No) and Max Hours'] || '',
      dry_ice_required: yes(s3['Dry Ice Required (Yes/No)']),
      packaging_standard: s3['Packaging Standard Referenced'] || '',
      consequence: s4['What Exceeding the Limit Affects'] || '',
      lab_action: s4['Lab Action per Source'] || '',
      temp_min_c: tempMin,
      temp_max_c: tempMax,
      max_hours_at_range: hours(s5['Max Hours Before Testing at That Range']),
      max_hours_cold_box: hours(s5['Max Hours If Kept in Cold Box']),
      max_hours_room_temp: hours(s5['Max Hours at Room Temperature']),
      allow_cold_box: !noLike(s3['Cold Box With Ice Packs Suitable (Yes/No/Only with conditions)']),
      allow_room_temp: yes(s3['Room Temperature Transport Allowed (Yes/No) and Max Hours']),
      dry_ice: yes(s3['Dry Ice Required (Yes/No)']),
      light_sensitive: yes(s2['Light Protection Required']) || yes(fallback.light_sensitive),
      do_not_refrigerate: doNotRefrigerate,
      stability_fallback: fallback.test_id ? {
        transport_temperature_range: fallback.transport_temperature_range || '',
        max_hours_to_testing_room: fallback.max_hours_to_testing_room || '',
        max_hours_to_testing_refrigerated: fallback.max_hours_to_testing_refrigerated || '',
        max_hours_to_testing_frozen: fallback.max_hours_to_testing_frozen || '',
        light_sensitive: fallback.light_sensitive || '',
        special_handling: fallback.special_handling || '',
      } : null,
    };
  }).sort((a, b) => a.test_id.localeCompare(b.test_id));

  const legacyAliases = {
    'Complete Blood Count': 'T1-HEM-001',
    'Malaria Smear + RDT': 'T1-HEM-006',
    'Sputum AFB': 'T1-TB-001',
    'Serum Biochemistry': 'T1-CHM-004',
    'Dengue NS1 Antigen': 'T1-SER-007',
  };

  const rejectionReasons = sheetObjects(p2['Rejection Reasons']).map(r => ({
    code: r['Rejection Code'],
    reason: r['Rejection Reason'],
    applies_to: r['Applies To'],
    typical_cause: r['Typical Cause'],
    system_flag_behaviour: r['System Flag Behaviour'],
    required_decision_maker: r['Required Decision Maker'],
    required_follow_up: r['Required Follow-Up'],
  })).sort((a, b) => a.code.localeCompare(b.code));

  const facilities = sheetObjects(p2['Facilities']).map(r => ({
    facility_id: r['Facility ID'],
    facility_name: r['Facility Name'],
    facility_type: r['Facility Type'],
    block_district: r['Block and District'],
    state: r['State'],
    registration_regime: r['Registration Regime'],
    registration_status: r['Registration Status'],
    last_verified_date: r['Last Verified Date'],
    hfr_id: r['HFR ID (Synthetic)'],
    bmw_cbwtf_tieup: r['Bio-Medical Waste Tie-Up'],
  })).sort((a, b) => a.facility_id.localeCompare(b.facility_id));

  const catalog = scrub({
    catalogVersion: CATALOG_VERSION,
    tests,
    legacyAliases,
    rejectionReasons,
    facilities,
  });

  const actors = sheetObjects(p2['Actors']).map(r => ({
    actor_token: r['Actor Token'], role: r['Role'], primary_facility: r['Primary Facility'],
    languages_known: r['Languages Known'], sms_only: r['SMS-Only'], device_channel: r['Device Channel'],
    hpr_id: r['HPR ID (Synthetic)'], allowed_signature_type: r['Allowed Signature Type'], active_status: r['Active Status'],
  })).sort((a, b) => a.actor_token.localeCompare(b.actor_token));
  const patients = sheetObjects(p2['Patients']).map(r => ({
    patient_token: r['Patient Token'], age_years: r['Age (Years)'], minor_status: r['Minor Status'], sex: r['Sex'],
    block_state: r['Block and State'], preferred_language: r['Preferred Language'], notice_preference: r['Notice Preference'],
    home_facility: r['Home Facility'], abha_status: r['ABHA Status (Synthetic)'],
  })).sort((a, b) => a.patient_token.localeCompare(b.patient_token));
  const accessMatrix = sheetObjects(p2['Access Matrix']).map(r => ({
    role: r.Role, information_category: r['Information Category'], view: r.View, create: r.Create,
    amend: r.Amend, authorise: r.Authorise, hiv_masking_rule: r['HIV Masking Rule'],
    minimisation_scope_rule: r['Minimisation / Scope Rule'],
  }));
  const complianceRegister = sheetObjects(p2['Compliance Register'])
    .filter(r => !['CR-19', 'CR-20'].includes(r['Register ID']))
    .map(r => ({
      register_id: r['Register ID'], law_or_standard: r['Law or Standard'],
      binding_or_benchmark: r['Binding or Benchmark'], key_requirement: r['Key Requirement'],
      how_modelled_in_data: r['How Modelled in Data'], related_edge_cases: r['Related Edge Cases'],
      verify_flag: r['VERIFY Flag'], synthetic: r.Synthetic,
    }));

  const ops = scrub({ catalogVersion: CATALOG_VERSION, actors, patients, accessMatrix, complianceRegister });

  mkdirSync(path.join(ROOT, 'server', 'data'), { recursive: true });
  writeFileSync(path.join(ROOT, 'src', 'lib', 'referenceCatalog.json'), JSON.stringify(catalog, null, 2) + '\n');
  writeFileSync(path.join(ROOT, 'server', 'data', 'seedOperations.json'), JSON.stringify(ops, null, 2) + '\n');
  console.log(`[catalog:import] tests=${tests.length} rejectionReasons=${rejectionReasons.length} facilities=${facilities.length} actors=${actors.length} patients=${patients.length} compliance=${complianceRegister.length}`);
}

main();
