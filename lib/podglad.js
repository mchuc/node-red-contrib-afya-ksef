'use strict';
/**
 * Czytelny podgląd faktury z XML KSeF (FA(2) / FA(3)) – do przeczytania i wydruku / zapisu jako PDF
 * w przeglądarce. Pokazuje wszystko, co ważne przy płaceniu: strony, pozycje, sumy VAT, należność,
 * rozliczenie, płatność (konta, terminy, opis), adnotacje, opisy dodatkowe, stopkę i załącznik.
 * To wizualizacja pomocnicza – dokumentem jest plik XML w KSeF.
 */

const crypto = require('crypto');
const { bloki, pole, odkoduj, czytajPlatnosc, kwotyZTekstu } = require('./platnosc');
const { kwotaTekst, dataPl, symbol } = require('./faktury');

const esc = (v) =>
  String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, (z) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[z]);

const RODZAJE = {
  VAT: 'Faktura VAT',
  KOR: 'Faktura korygująca',
  ZAL: 'Faktura zaliczkowa',
  ROZ: 'Faktura rozliczeniowa',
  UPR: 'Faktura uproszczona',
  KOR_ZAL: 'Korekta faktury zaliczkowej',
  KOR_ROZ: 'Korekta faktury rozliczeniowej',
};

const STAWKI = [
  ['P_13_1', 'P_14_1', 'stawka podstawowa (23% / 22%)'],
  ['P_13_2', 'P_14_2', 'stawka obniżona (8% / 7%)'],
  ['P_13_3', 'P_14_3', 'stawka obniżona (5%)'],
  ['P_13_4', 'P_14_4', 'ryczałt dla taksówek'],
  ['P_13_5', 'P_14_5', 'procedura OSS'],
  ['P_13_6_1', '', '0% – dostawa w kraju'],
  ['P_13_6_2', '', '0% – WDT'],
  ['P_13_6_3', '', '0% – eksport'],
  ['P_13_7', '', 'zwolnione (zw)'],
  ['P_13_8', '', 'poza krajem (np)'],
  ['P_13_9', '', 'art. 100 ust. 1 pkt 4 (np)'],
  ['P_13_10', '', 'odwrotne obciążenie'],
  ['P_13_11', '', 'procedura marży'],
];

const ADRES_QR = { prod: 'https://qr.ksef.mf.gov.pl', demo: 'https://qr-demo.ksef.mf.gov.pl', test: 'https://qr-test.ksef.mf.gov.pl' };

const liczba = (v) => (v === '' || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));
/** Stawka VAT pozycji: „23” → „23%”, „zw”, „np I”… (bez spacji z brzegów). */
const stawkaTekst = (v) => {
  const t = String(v || '').trim();
  return /^\d+(\.\d+)?$/.test(t) ? `${t}%` : t;
};

/**
 * Netto, VAT i brutto pozycji. Z faktury, gdy są (P_11, P_11A, P_11Vat); inaczej VAT wyliczony ze stawki
 * (zw / np / oo / 0% → VAT 0). wyliczone: true, gdy VAT policzony tutaj (grosze mogą się różnić od sumy faktury).
 */
function kwotyPozycji(w) {
  const r = (x) => Math.round(x * 100) / 100;
  const t = String(pole(w, 'P_12') || '').trim();
  const stawka = /^\d+(\.\d+)?$/.test(t) ? Number(t) : 0;
  let netto = liczba(pole(w, 'P_11'));
  let brutto = liczba(pole(w, 'P_11A'));
  let vat = liczba(pole(w, 'P_11Vat'));
  let wyliczone = false;
  if (netto === null && brutto !== null) {
    netto = vat !== null ? r(brutto - vat) : r(brutto / (1 + stawka / 100));
    wyliczone = vat === null && stawka > 0;
  }
  if (netto === null) return { netto: null, vat: null, brutto: null, wyliczone: false };
  if (vat === null) {
    vat = brutto !== null ? r(brutto - netto) : r((netto * stawka) / 100);
    if (brutto === null && stawka > 0) wyliczone = true;
  }
  if (brutto === null) brutto = r(netto + vat);
  return { netto, vat, brutto, wyliczone };
}

const kw = (v, waluta) => (liczba(v) === null ? '' : `${kwotaTekst(liczba(v))}${waluta ? ` ${esc(symbol(waluta))}` : ''}`);

/** Kwoty związane z płatnością podświetlone w tekście uwag. */
function podswietl(tekst) {
  return esc(tekst).replace(
    /(?<![\d.,])(\d{1,3}(?:[  .]\d{3})+|\d+)[,.](\d{2})(?![.,]?\d)/g,
    (m) => `<mark>${m}</mark>`,
  );
}

function podmiot(xml, tytul) {
  if (!xml) return '';
  const d = bloki(xml, 'DaneIdentyfikacyjne')[0] || '';
  const a = bloki(xml, 'Adres')[0] || '';
  const ident = pole(d, 'NIP')
    ? `NIP ${pole(d, 'NIP')}`
    : pole(d, 'NrVatUE')
      ? `VAT UE ${pole(d, 'KodUE')}${pole(d, 'NrVatUE')}`
      : pole(d, 'NrID')
        ? `ID ${pole(d, 'KodKraju')} ${pole(d, 'NrID')}`
        : '';
  const kontakt = bloki(xml, 'DaneKontaktowe')
    .map((k) => [pole(k, 'Email'), pole(k, 'Telefon')].filter(Boolean).join(', '))
    .filter(Boolean);
  const rola = pole(xml, 'OpisRoli') || ({ 1: 'faktor', 2: 'odbiorca', 3: 'podmiot pierwotny', 4: 'dodatkowy nabywca', 5: 'wystawca faktury', 6: 'dokonujący płatności', 7: 'JST – wystawca', 8: 'JST – odbiorca', 9: 'członek grupy VAT – wystawca', 10: 'członek grupy VAT – odbiorca', 11: 'pracownik' })[pole(xml, 'Rola')] || '';
  return `<section class="strona"><h3>${esc(tytul)}${rola ? ` <small>(${esc(rola)})</small>` : ''}</h3>
<b>${esc(pole(d, 'Nazwa') || '–')}</b>${ident ? `<br>${esc(ident)}` : ''}
${[pole(a, 'AdresL1'), pole(a, 'AdresL2')].filter(Boolean).map((l) => `<br>${esc(l)}`).join('')}${pole(a, 'KodKraju') && pole(a, 'KodKraju') !== 'PL' ? `<br>${esc(pole(a, 'KodKraju'))}` : ''}
${kontakt.length ? `<br><span class="dr">${esc(kontakt.join(' · '))}</span>` : ''}${pole(xml, 'NrKlienta') ? `<br><span class="dr">nr klienta: ${esc(pole(xml, 'NrKlienta'))}</span>` : ''}</section>`;
}

function tabelaZalacznika(t) {
  const kolumny = bloki(bloki(t, 'TNaglowek')[0] || '', 'Kol').map((k) => pole(k, 'NKom'));
  const wiersze = bloki(t, 'Wiersz').map((w) => bloki(w, 'WKom').map(odkoduj));
  const suma = bloki(bloki(t, 'Suma')[0] || '', 'SKom').map(odkoduj);
  const meta = bloki(t, 'TMetaDane').map((m) => `${esc(pole(m, 'TKlucz'))}: ${esc(pole(m, 'TWartosc'))}`);
  return `${meta.length ? `<p class="dr">${meta.join(' · ')}</p>` : ''}${pole(t, 'Opis') ? `<p>${podswietl(pole(t, 'Opis'))}</p>` : ''}
<table><thead><tr>${kolumny.map((k) => `<th>${esc(k)}</th>`).join('')}</tr></thead><tbody>
${wiersze.map((w) => `<tr>${w.map((c) => `<td>${podswietl(c)}</td>`).join('')}</tr>`).join('')}
${suma.length ? `<tr class="razem">${suma.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>` : ''}</tbody></table>`;
}

/**
 * XML faktury → treść HTML podglądu (bez <html>, do szkieletu strony).
 * o: { ksef, srodowisko, otrzymana }
 */
function podgladFaktury(xml, o = {}) {
  const tekst = String(xml || '');
  if (!/<(?:[\w.-]+:)?Faktura[\s>]/.test(tekst)) {
    return '<p class="uw">Podgląd obsługuje faktury FA(2) i FA(3). Otwórz plik XML, żeby zobaczyć tę fakturę.</p>';
  }
  const fa = bloki(tekst, 'Fa')[0] || '';
  const waluta = pole(fa, 'KodWaluty') || 'PLN';
  const p = czytajPlatnosc(tekst);
  const kod = (/kodSystemowy="([^"]+)"/.exec(tekst) || [])[1] || '';
  const rodzaj = pole(fa, 'RodzajFaktury');
  const numer = pole(fa, 'P_2');
  const czesci = [];

  // nagłówek
  const okres = bloki(fa, 'OkresFa')[0];
  const sprzedaz = okres ? `${dataPl(pole(okres, 'P_6_Od'))} – ${dataPl(pole(okres, 'P_6_Do'))}` : dataPl(pole(fa, 'P_6'));
  czesci.push(`<header class="fv"><div><div class="dr">${esc(kod)}</div><h1>${esc(RODZAJE[rodzaj] || rodzaj || 'Faktura')} nr ${esc(numer)}</h1>
<div>Data wystawienia: <b>${esc(dataPl(pole(fa, 'P_1')))}</b>${pole(fa, 'P_1M') ? `, ${esc(pole(fa, 'P_1M'))}` : ''}${sprzedaz ? ` · data sprzedaży: ${esc(sprzedaz)}` : ''}</div>
${o.ksef ? `<div>Numer KSeF: <span class="ks">${esc(o.ksef)}</span></div>` : ''}</div></header>`);

  // korekta
  if (/^KOR/.test(rodzaj)) {
    const kor = bloki(fa, 'DaneFaKorygowanej')
      .map((d) => `${esc(pole(d, 'NrFaKorygowanej'))} z ${esc(dataPl(pole(d, 'DataWystFaKorygowanej')))}${pole(d, 'NrKSeFFaKorygowanej') ? ` (KSeF ${esc(pole(d, 'NrKSeFFaKorygowanej'))})` : ''}`)
      .join('; ');
    czesci.push(`<p class="kor">Korekta faktury ${kor || '–'}${pole(fa, 'PrzyczynaKorekty') ? ` · przyczyna: ${esc(pole(fa, 'PrzyczynaKorekty'))}` : ''}</p>`);
  }

  // strony
  const podmioty3 = bloki(tekst, 'Podmiot3').map((x) => podmiot(x, 'Podmiot trzeci')).join('');
  czesci.push(`<div class="strony">${podmiot(bloki(tekst, 'Podmiot1')[0], 'Sprzedawca')}${podmiot(bloki(tekst, 'Podmiot2')[0], 'Nabywca')}${podmioty3}</div>`);

  // pozycje – netto, VAT i brutto każdej pozycji
  const wiersze = bloki(fa, 'FaWiersz');
  if (wiersze.length) {
    const wgBrutto = wiersze.some((w) => pole(w, 'P_9B') || pole(w, 'P_11A'));
    const zRabatem = wiersze.some((w) => liczba(pole(w, 'P_10')));
    let wyliczone = false;
    const pozycje = wiersze.map((w) => {
      const k = kwotyPozycji(w);
      if (k.wyliczone) wyliczone = true;
      return { w, ...k };
    });
    const sumaPoz = (klucz) => Math.round(pozycje.reduce((a, x) => a + Math.round((x[klucz] || 0) * 100), 0)) / 100;
    czesci.push(`<h2>Pozycje</h2><div class="tw"><table class="poz"><thead><tr><th>Lp.</th><th>Nazwa</th><th class="n">Ilość</th><th>J.m.</th>
<th class="n">Cena ${wgBrutto ? 'brutto' : 'netto'}</th>${zRabatem ? '<th class="n">Rabat</th>' : ''}<th class="n">Netto</th><th class="n">VAT</th><th class="n">Kwota VAT</th><th class="n">Brutto</th></tr></thead><tbody>
${pozycje
  .map(
    ({ w, netto, vat, brutto }, i) => `<tr><td>${esc(pole(w, 'NrWierszaFa') || i + 1)}</td><td>${esc(pole(w, 'P_7'))}${pole(w, 'Indeks') ? `<span class="dr"> · ${esc(pole(w, 'Indeks'))}</span>` : ''}</td>
<td class="n">${esc(pole(w, 'P_8B'))}</td><td>${esc(pole(w, 'P_8A'))}</td><td class="n">${kw(wgBrutto ? pole(w, 'P_9B') : pole(w, 'P_9A'))}</td>
${zRabatem ? `<td class="n">${kw(pole(w, 'P_10'))}</td>` : ''}<td class="n">${kw(netto)}</td><td class="n">${esc(stawkaTekst(pole(w, 'P_12')))}</td><td class="n">${kw(vat)}</td><td class="n"><b>${kw(brutto)}</b></td></tr>`,
  )
  .join('')}<tr class="razem"><td></td><td>Razem pozycje</td><td></td><td></td><td></td>${zRabatem ? '<td></td>' : ''}<td class="n">${kw(sumaPoz('netto'))}</td><td></td><td class="n">${kw(sumaPoz('vat'))}</td><td class="n">${kw(sumaPoz('brutto'), waluta)}</td></tr></tbody></table></div>${
      wyliczone ? '<p class="dr">VAT i brutto pozycji wyliczone ze stawki – faktura liczy VAT od sumy, więc grosze mogą się różnić od podsumowania.</p>' : ''
    }`);
  }

  // podsumowanie VAT i należność – z brutto dla każdej stawki
  const wierszeStawek = STAWKI.filter(([n]) => liczba(pole(fa, n)) !== null).map(([n, v, opis]) => {
    const netto = liczba(pole(fa, n)) || 0;
    const vat = v ? liczba(pole(fa, v)) || 0 : 0;
    return { opis, netto, vat: v ? vat : null, brutto: Math.round((netto + vat) * 100) / 100 };
  });
  const suma = (klucz) => Math.round(wierszeStawek.reduce((a, x) => a + Math.round((x[klucz] || 0) * 100), 0)) / 100;
  const stawki = wierszeStawek.map(
    (x) => `<tr><td>${x.opis}</td><td class="n">${kw(x.netto)}</td><td class="n">${x.vat === null ? '–' : kw(x.vat)}</td><td class="n">${kw(x.brutto)}</td></tr>`,
  );
  const razemStawek = wierszeStawek.length > 1 ? `<tr class="pr"><td>Razem</td><td class="n">${kw(suma('netto'))}</td><td class="n">${kw(suma('vat'))}</td><td class="n">${kw(suma('brutto'))}</td></tr>` : '';
  czesci.push(`<h2>Podsumowanie</h2><div class="tw"><table class="sum"><thead><tr><th>Stawka</th><th class="n">Netto</th><th class="n">VAT</th><th class="n">Brutto</th></tr></thead>
<tbody>${stawki.join('')}${razemStawek}<tr class="razem"><td>Należność ogółem (brutto)</td><td class="n" colspan="3">${kw(pole(fa, 'P_15'), waluta)}</td></tr></tbody></table></div>`);
  if (pole(fa, 'KursWalutyZ')) czesci.push(`<p class="dr">Kurs waluty: ${esc(pole(fa, 'KursWalutyZ'))}</p>`);

  // rozliczenie (obciążenia / odliczenia / do zapłaty)
  const rozl = bloki(fa, 'Rozliczenie')[0];
  if (rozl) {
    const poz = [
      ...bloki(rozl, 'Obciazenia').map((b) => `<tr><td>obciążenie: ${podswietl(pole(b, 'Powod'))}</td><td class="n">+${kw(pole(b, 'Kwota'))}</td></tr>`),
      ...bloki(rozl, 'Odliczenia').map((b) => `<tr><td>odliczenie: ${podswietl(pole(b, 'Powod'))}</td><td class="n">−${kw(pole(b, 'Kwota'))}</td></tr>`),
    ];
    const sumaOb = pole(rozl, 'SumaObciazen') || (bloki(rozl, 'Obciazenia').length ? String(bloki(rozl, 'Obciazenia').reduce((a, b) => a + (liczba(pole(b, 'Kwota')) || 0), 0)) : '');
    const sumaOd = pole(rozl, 'SumaOdliczen') || (bloki(rozl, 'Odliczenia').length ? String(bloki(rozl, 'Odliczenia').reduce((a, b) => a + (liczba(pole(b, 'Kwota')) || 0), 0)) : '');
    const sumy = [
      `<tr class="pr"><td>Faktura (brutto)</td><td class="n">${kw(pole(fa, 'P_15'))}</td></tr>`,
      sumaOb ? `<tr class="pr"><td>Suma obciążeń</td><td class="n">+${kw(sumaOb)}</td></tr>` : '',
      sumaOd ? `<tr class="pr"><td>Suma odliczeń</td><td class="n">−${kw(sumaOd)}</td></tr>` : '',
    ].join('');
    const koniec = pole(rozl, 'DoZaplaty')
      ? `${sumy}<tr class="razem"><td>Do zapłaty</td><td class="n">${kw(pole(rozl, 'DoZaplaty'), waluta)}</td></tr>`
      : pole(rozl, 'DoRozliczenia')
        ? `${sumy}<tr class="razem"><td>Do rozliczenia (nadpłata)</td><td class="n">${kw(pole(rozl, 'DoRozliczenia'), waluta)}</td></tr>`
        : '';
    czesci.push(`<h2>Rozliczenie</h2><div class="tw"><table class="sum"><tbody>${poz.join('')}${koniec}</tbody></table></div>`);
  }

  // płatność
  const pl = [];
  if (p.zaplacono) pl.push(`<b class="ok">Zapłacono</b>${p.dataZaplaty ? ` ${esc(dataPl(p.dataZaplaty))}` : ''}`);
  if (p.czesciowo) pl.push('<b>Zapłacono w części</b>');
  if (p.forma) pl.push(`Forma płatności: <b>${esc(p.forma)}</b>`);
  if (p.terminy.length) pl.push(`Termin płatności: <b>${p.terminy.map((t) => esc(dataPl(t))).join(', ')}</b>`);
  [...p.kontaFaktora.map((k) => ['Konto faktora', k]), ...p.konta.map((k) => ['Konto', k])].forEach(([etykieta, k]) =>
    pl.push(`${etykieta}: <b class="ks">${esc(k.czytelny)}</b>${k.bank ? ` · ${esc(k.bank)}` : ''}${k.swift ? ` · SWIFT ${esc(k.swift)}` : ''}${k.poprawny ? '' : ' <span class="uw">(zła suma kontrolna)</span>'}`),
  );
  if (p.skonto) pl.push(`Skonto: ${esc(p.skonto)}`);
  if (p.link) pl.push(`Link do płatności: ${esc(p.link)}`);
  if (p.ipksef) pl.push(`IPKSeF: ${esc(p.ipksef)}`);
  if (pl.length) czesci.push(`<h2>Płatność</h2><p class="pl">${pl.join('<br>')}</p>`);

  // adnotacje
  const adn = bloki(fa, 'Adnotacje')[0] || '';
  const notki = [];
  if (pole(adn, 'P_18A') === '1') notki.push('mechanizm podzielonej płatności (split payment)');
  if (pole(adn, 'P_16') === '1') notki.push('metoda kasowa');
  if (pole(adn, 'P_17') === '1') notki.push('samofakturowanie');
  if (pole(adn, 'P_18') === '1') notki.push('odwrotne obciążenie');
  if (pole(adn, 'P_19') === '1') notki.push(`zwolnienie z VAT: ${esc(pole(adn, 'P_19A') || pole(adn, 'P_19B') || pole(adn, 'P_19C'))}`);
  if (pole(adn, 'P_PMarzy') === '1') notki.push('procedura marży');
  if (notki.length) czesci.push(`<p class="dr">Adnotacje: ${notki.join(' · ')}</p>`);

  // uwagi: opisy dodatkowe, opis płatności, stopka, załącznik (kwoty podświetlone)
  const uwagi = p.uwagi.filter((u) => u.skad !== 'załącznik' && u.skad !== 'rozliczenie'); // te mają własne sekcje
  if (uwagi.length) {
    czesci.push(`<h2>Uwagi i opisy</h2><dl class="uwagi">${uwagi
      .map((u) => `<dt>${esc(u.klucz || u.skad)}</dt><dd>${u.kwoty.length ? podswietl(u.tekst) : esc(u.tekst)}</dd>`)
      .join('')}</dl>`);
  }
  const zal = bloki(tekst, 'BlokDanych');
  if (zal.length) {
    czesci.push(`<h2>Załącznik</h2>${zal
      .map((b) => {
        const meta = bloki(b, 'MetaDane').map((m) => `<dt>${esc(pole(m, 'ZKlucz'))}</dt><dd>${podswietl(pole(m, 'ZWartosc'))}</dd>`);
        return `<section class="zal">${pole(b, 'ZNaglowek') ? `<h3>${esc(pole(b, 'ZNaglowek'))}</h3>` : ''}${meta.length ? `<dl class="uwagi">${meta.join('')}</dl>` : ''}
${bloki(b, 'Akapit').map((a) => `<p>${podswietl(odkoduj(a))}</p>`).join('')}${bloki(b, 'Tabela').map(tabelaZalacznika).join('')}</section>`;
      })
      .join('')}`);
  }

  // stopka: rejestry
  const rej = bloki(bloki(tekst, 'Stopka')[0] || '', 'Rejestry')
    .map((r) => [pole(r, 'PelnaNazwa'), pole(r, 'KRS') && `KRS ${pole(r, 'KRS')}`, pole(r, 'REGON') && `REGON ${pole(r, 'REGON')}`, pole(r, 'BDO') && `BDO ${pole(r, 'BDO')}`].filter(Boolean).join(' · '))
    .filter(Boolean);
  if (rej.length) czesci.push(`<p class="dr">${rej.map(esc).join('<br>')}</p>`);

  // link weryfikacyjny KSeF (KOD I): NIP sprzedawcy, data wystawienia, SHA-256 pliku (Base64URL)
  const nipSprzedawcy = pole(bloki(bloki(tekst, 'Podmiot1')[0] || '', 'DaneIdentyfikacyjne')[0] || '', 'NIP');
  const data = pole(fa, 'P_1');
  if (o.ksef && nipSprzedawcy && /^\d{4}-\d{2}-\d{2}$/.test(data)) {
    const skrot = crypto.createHash('sha256').update(Buffer.from(tekst, 'utf8')).digest('base64url');
    const url = `${ADRES_QR[o.srodowisko] || ADRES_QR.prod}/invoice/${nipSprzedawcy}/${data.slice(8, 10)}-${data.slice(5, 7)}-${data.slice(0, 4)}/${skrot}`;
    czesci.push(`<p class="dr">Weryfikacja w KSeF: <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a></p>`);
  }
  czesci.push('<p class="dr">Wizualizacja pomocnicza (afya-ksef). Dokumentem jest plik XML faktury w KSeF.</p>');

  return czesci.join('\n');
}

const STYL_PODGLADU = `
.fv h1{font-size:20px;margin:2px 0 6px}.fv{border-bottom:2px solid var(--ln);padding-bottom:10px;margin-bottom:12px}
.strony{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin:10px 0}
.strona{border:1px solid var(--ln);border-radius:10px;padding:10px 12px;line-height:1.5}.strona h3{margin:0 0 4px;font-size:12px;color:var(--tx2);text-transform:uppercase;letter-spacing:.05em}
.dr{color:var(--tx2);font-size:12px}.kor{background:var(--w);color:var(--wt);border-radius:8px;padding:8px 10px}
.pl{line-height:1.8}.ok{color:var(--pt)}.uw{color:var(--kt)}
dl.uwagi{display:grid;grid-template-columns:minmax(110px,auto) 1fr;gap:6px 14px;margin:0}dl.uwagi dt{color:var(--tx2);font-size:12px;padding-top:2px}dl.uwagi dd{margin:0}
mark{background:#ffe27a;color:#3a2a00;border-radius:3px;padding:0 2px}
table.sum{max-width:620px}tr.pr td{color:var(--tx2)}table.poz td b{font-weight:600}.zal{border-left:3px solid var(--ln);padding-left:12px;margin:8px 0}
.akcje{display:flex;gap:8px;margin:0 0 14px;flex-wrap:wrap}.akcje a,.akcje button{font:inherit;font-size:13px;padding:6px 12px;border-radius:8px;border:1px solid var(--ln);background:var(--card);color:var(--tx);text-decoration:none;cursor:pointer}
.akcje button{background:var(--acc);color:#fff;border-color:var(--acc)}
@media print{body{background:#fff;color:#000}main{max-width:none;padding:0}.card{border:0;padding:0}.akcje{display:none}mark{background:#ffe27a}
a{color:#000}.tw{overflow:visible}@page{margin:14mm}}
`;

module.exports = { podgladFaktury, STYL_PODGLADU, podswietl, kwotyZTekstu };
