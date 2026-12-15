# mano.vilniustech pažymių skaičiuoklė

Naršyklės plėtinys (Chrome, Dia, Edge, Brave ir kitos Chromium naršyklės) svetainei [mano.vilniustech.lt](https://mano.vilniustech.lt).

Plėtinys prie „Studijų rezultatų“ prideda du skirtukus:

- **Skaičiuoklė.** Įrašai spėjamus pažymius ir matai kaupiamąjį balą, galutinį pažymį ir semestro svertinį vidurkį. Galima pasirinkti ir senus semestrus.
- **Ko reikia egzamine?** Kiekvienam dalykui parodo, kokio egzamino pažymio reikia norimam galutiniam (5–10).
- **Prisegti puslapiai.** Užvedus pelę ant meniu punkto ar skirtuko, atsiranda 📌. Paspaudus jis prisegamas šoniniame meniu po „Pradžia“.
- **Pradžios puslapis.** Šiandienos paskaitos (su visos savaitės tvarkaraščiu pagal 1/2 savaitę), kita paskaita, šios savaitės atsiskaitymai, nauji pažymiai, artėjantys egzaminai ir vėluojantys darbai. Valdiklius galima suskleisti ar paslėpti. Svetainės skelbimai ir renginiai paslėpti, bet juos galima parodyti. Raudonas „Reikia pagalbos?“ mygtukas paslėptas.
- **Atsiskaitymai.** Laiko juosta (su filtrais pagal dalyką, būseną, tipą, šaltinį, laikotarpį, pažymį ir paieška) su egzaminais, įvertintais darbais, Moodle užduotimis (terminai, pateikta ar ne, pažymiai ir dėstytojų komentarai) ir tavo įrašais. Ją galima eksportuoti į kalendorių (.ics), o paskaitų tvarkaraštį taip pat.

Moodle duomenys atnaujinami fone kas valandą. Jei prisijungimas prie Moodle baigėsi, plėtinys parodo pranešimą.

## Įdiegimas

1. Atsisiųsk kodą: žaliame mygtuke **Code** pasirink **Download ZIP** ir išskleisk archyvą. Arba, jei turi git: `git clone https://github.com/Kysonati/manovilniustech_extension`.
2. Naršyklėje atsidaryk `chrome://extensions` (Dia: `dia://extensions`).
3. Viršuje dešinėje įjunk **Developer mode**.
4. Spausk **Load unpacked** ir pasirink išskleistą aplanką (tą, kuriame yra `manifest.json`).
5. Atsidaryk mano.vilniustech.lt ir eik į „Studijų rezultatai“.

## Atnaujinimas

Kartą per dieną plėtinys patikrina, ar čia yra naujesnė versija. Jei yra, skirtuke pasirodo juosta „Yra nauja plėtinio versija“.

- **Jei įdiegei per git:** aplanke paleisk `git pull`.
- **Jei įdiegei iš ZIP:** atsisiųsk naują ZIP ir jo turiniu pakeisk senus failus tame pačiame aplanke.

Tada `chrome://extensions` puslapyje prie plėtinio spausk ↻ (Reload). Įrašyti spėjimai ir pastabos išlieka.

## Privatumas

- Visi duomenys (pažymiai, spėjimai, pastabos, Moodle užduotys) laikomi tik tavo naršyklėje (`chrome.storage.local`).
- Plėtinys jungiasi tik prie mano.vilniustech.lt, moodle.vilniustech.lt ir fs.vilniustech.lt (VILNIUS TECH prisijungimas), naudodamas tavo esamą prisijungimą. Slaptažodžių jis nemato ir nesaugo.
- Atnaujinimų patikrai jis kartą per dieną atsisiunčia šios repozitorijos `manifest.json` iš raw.githubusercontent.com. Jokie tavo duomenys niekur nesiunčiami.

Tai neoficialus plėtinys, nesusijęs su VILNIUS TECH.
