#!/usr/bin/env node

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const {
  buildPhpContextPackets,
  matchConcepts,
  normalizeSourceTerm,
} = require('../scripts/translation-context-packets');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`✗ ${name}`);
    console.log(`  ${error.message}`);
    failed++;
  }
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'translation-context-'));
  fs.mkdirSync(path.join(dir, 'source/php'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'translations/php/da_DK'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'source/php/woocommerce-pos.pot'), `msgid ""
msgstr ""
"Project-Id-Version: WooCommerce POS\\n"

#. translators: Label for a receipt data field in the template editor.
#. translators: Standalone label used in printed receipt templates.
#: includes/Services/Receipt_Data_Schema.php:853
#: includes/Services/Receipt_I18n_Labels.php:169
#: templates/receipt.php:360
msgid "Tendered"
msgstr ""

#: includes/Services/Receipt_Data_Schema.php:852
msgid "Amount"
msgstr ""

#: includes/Services/Receipt_Data_Schema.php:854
msgid "Change"
msgstr ""

#: includes/Gateways/Cash.php:48
msgid "Amount Tendered"
msgstr ""

#: includes/Gateways/Cash.php:52
msgid "Tendered amount must be zero or greater."
msgstr ""
`);

  fs.writeFileSync(path.join(dir, 'translations/php/da_DK/woocommerce-pos-da_DK.po'), `msgid ""
msgstr ""
"Project-Id-Version: WooCommerce POS\\n"
"Language: da_DK\\n"

#: includes/Gateways/Cash.php:48
msgid "Amount Tendered"
msgstr "Indbetalt beløb"

#: includes/Gateways/Cash.php:52
msgid "Tendered amount must be zero or greater."
msgstr "Modtaget beløb skal være nul eller højere."
`);

  return dir;
}

test('normalizes source terms case-insensitively with stable whitespace', () => {
  assert.strictEqual(normalizeSourceTerm('  Tendered\nAmount  '), 'tendered amount');
});

test('matches glossary concepts by full source term, not arbitrary substring', () => {
  const tendered = matchConcepts('Tendered');
  assert.ok(tendered.some(concept => concept.id === 'amount_tendered'));

  const contender = matchConcepts('Contender');
  assert.ok(!contender.some(concept => concept.id === 'amount_tendered'));
});

test('matches change-as-modification concept on the cashier or store change error, not on Change due', () => {
  const matches = matchConcepts('POS cashier or store change was not applied because its change record could not be written. Try again.');
  assert.ok(matches.some(concept => concept.id === 'change_as_modification'));

  const changeDue = matchConcepts('Change due');
  assert.ok(!changeDue.some(concept => concept.id === 'change_as_modification'));
});

const hasConcept = (matches, id) => matches.some(concept => concept.id === id);

test('change_due skips the excluded swap-reader and generic change keys', () => {
  assert.ok(hasConcept(matchConcepts('Change', undefined, 'register.reason_change'), 'change_due'));
  assert.ok(hasConcept(matchConcepts('Change {amount}', undefined, 'pos_checkout.change_due'), 'change_due'));
  assert.ok(!hasConcept(matchConcepts('Change', undefined, 'pos_checkout.change_reader'), 'change_due'));
  assert.ok(!hasConcept(matchConcepts('Change', undefined, 'common.change'), 'change_due'));
  assert.ok(hasConcept(matchConcepts('Change'), 'change_due'), 'PO path (no key) still matches');
});

test('type_verb matches only the percent_type key', () => {
  assert.ok(hasConcept(matchConcepts('Type', undefined, 'pos_checkout.percent_type'), 'type_verb'));
  assert.ok(!hasConcept(matchConcepts('Type', undefined, 'common.type'), 'type_verb'));
  assert.ok(!hasConcept(matchConcepts('Type'), 'type_verb'), 'only_keys never matches without a key');
});

test('checkout matches the payment step, not the store checkout or the scanner sound', () => {
  assert.ok(hasConcept(matchConcepts('Checkout did not finish, and the cart is still safe to retry.', undefined, 'health.logs.error_summary.CHECKOUT101'), 'checkout'));
  assert.ok(hasConcept(matchConcepts('Checkout'), 'checkout'), 'PO path (no key) still matches');
  for (const key of ['pos_checkout.legacy_tab', 'pos_cart.coupon_type_unsupported_store_checkout', 'settings.barcode_sound_theme_checkout']) {
    assert.ok(!hasConcept(matchConcepts('Store checkout', undefined, key), 'checkout'), key);
  }
});

test('exclude_keys and only_keys never let a concept match without its source_terms', () => {
  const concepts = [
    { id: 'excluded', source_terms: ['Alpha'], exclude_keys: ['^other\\.key$'], meaning: 'm' },
    { id: 'only', source_terms: ['Alpha'], only_keys: ['^some\\.key$'], meaning: 'm' },
  ];
  assert.deepStrictEqual(matchConcepts('Beta', concepts, 'some.key'), []);
  assert.deepStrictEqual(matchConcepts('Beta', concepts, 'other.key'), []);
  assert.deepStrictEqual(matchConcepts('Beta', concepts), []);
  assert.deepStrictEqual(matchConcepts('Alpha', concepts, 'some.key').map(c => c.id), ['excluded', 'only']);
  assert.deepStrictEqual(matchConcepts('Alpha', concepts, 'other.key').map(c => c.id), []);
  assert.deepStrictEqual(matchConcepts('Alpha', concepts).map(c => c.id), ['excluded']);
});

test('matches multi-word glossary concepts across punctuation', () => {
  const matches = matchConcepts('Amount-Tendered');
  assert.ok(matches.some(concept => concept.id === 'amount_tendered'));
});

test('builds PHP context packet with translator comments and source references', () => {
  const root = makeTempRepo();
  const packets = buildPhpContextPackets({ rootDir: root, locale: 'da_DK', domain: 'woocommerce-pos' });
  const tendered = packets.entries.find(packet => packet.entry.msgid === 'Tendered');

  assert.ok(tendered, 'expected Tendered packet');
  assert.deepStrictEqual(tendered.entry.translator_comments, [
    'Label for a receipt data field in the template editor.',
    'Standalone label used in printed receipt templates.',
  ]);
  assert.deepStrictEqual(tendered.entry.references, [
    'includes/Services/Receipt_Data_Schema.php:853',
    'includes/Services/Receipt_I18n_Labels.php:169',
    'templates/receipt.php:360',
  ]);
  assert.ok(tendered.source_usage.nearby_source_strings.includes('Amount'));
  assert.ok(tendered.source_usage.nearby_source_strings.includes('Change'));
});

test('adds capped related same-locale translations for matching source terms', () => {
  const root = makeTempRepo();
  const packets = buildPhpContextPackets({ rootDir: root, locale: 'da_DK', domain: 'woocommerce-pos' });
  const tendered = packets.entries.find(packet => packet.entry.msgid === 'Tendered');
  const relatedIds = tendered.related_existing_translations.map(entry => entry.msgid);

  assert.ok(relatedIds.includes('Amount Tendered'));
  assert.ok(relatedIds.includes('Tendered amount must be zero or greater.'));
  assert.ok(tendered.related_existing_translations.length <= 10);
  assert.strictEqual(tendered.risk.level, 'high');
});

test('CLI writes a stable PHP context artifact and prints its path', () => {
  const { execFileSync } = require('child_process');
  const root = makeTempRepo();
  const outDir = path.join(root, 'translation-context/php');
  const stdout = execFileSync(process.execPath, [
    path.join(__dirname, '../scripts/translation-context-packets.js'),
    '--type', 'php',
    '--locale', 'da_DK',
    '--domain', 'woocommerce-pos',
    '--root-dir', root,
    '--out-dir', outDir,
  ], { encoding: 'utf8' }).trim();

  assert.strictEqual(stdout, path.join(outDir, 'woocommerce-pos.context.json'));
  const artifact = JSON.parse(fs.readFileSync(stdout, 'utf8'));
  assert.strictEqual(artifact.domain, 'woocommerce-pos');
  assert.ok(artifact.entries.some(packet => packet.entry.msgid === 'Tendered'));
});
if (failed > 0) {
  console.error(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
console.log(`\n${passed} passed, ${failed} failed`);
