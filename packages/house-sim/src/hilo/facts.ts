/**
 * Sample fact sets for Higher or Lower Live (local runs and tests). Figures are the commonly cited
 * values from the named sources; an editor re-checks every pack before it airs.
 */
import type { FactSet } from "./pack.ts";

export const US_CITIES: FactSet = {
  id: "us-cities-2020",
  measure: "population, 2020 US census",
  comparative: "bigger",
  source: "US Census Bureau, 2020 decennial census (city proper)",
  facts: [
    ["New York", 8804190], ["Los Angeles", 3898747], ["Chicago", 2746388], ["Houston", 2304580], ["Phoenix", 1608139],
    ["Philadelphia", 1603797], ["San Antonio", 1434625], ["San Diego", 1386932], ["Dallas", 1304379], ["San Jose", 1013240],
    ["Austin", 961855], ["Jacksonville", 949611], ["Fort Worth", 918915], ["Columbus", 905748], ["Indianapolis", 887642],
    ["Charlotte", 874579], ["San Francisco", 873965], ["Seattle", 737015], ["Denver", 715522], ["Washington", 689545],
    ["Nashville", 689447], ["Oklahoma City", 681054], ["El Paso", 678815], ["Boston", 675647], ["Portland", 652503],
    ["Las Vegas", 641903], ["Detroit", 639111], ["Memphis", 633104], ["Baltimore", 585708], ["Milwaukee", 577222],
    ["Albuquerque", 564559], ["Tucson", 542629], ["Fresno", 542107], ["Sacramento", 524943], ["Kansas City", 508090],
    ["Atlanta", 498715], ["Omaha", 486051], ["Raleigh", 467665], ["Miami", 442241], ["Minneapolis", 429954],
  ].map(([name, value]) => ({ name: name as string, value: value as number, unit: "people" })),
};

export const MOUNTAINS: FactSet = {
  id: "mountains",
  measure: "summit elevation in metres",
  comparative: "taller",
  source: "Commonly cited summit elevations (national surveys)",
  facts: [
    ["Mount Everest", 8849], ["K2", 8611], ["Kangchenjunga", 8586], ["Lhotse", 8516], ["Makalu", 8485],
    ["Cho Oyu", 8188], ["Dhaulagiri I", 8167], ["Manaslu", 8163], ["Nanga Parbat", 8126], ["Annapurna I", 8091],
    ["Aconcagua", 6961], ["Denali", 6190], ["Mount Kenya", 5199], ["Kilimanjaro", 5895], ["Mount Elbrus", 5642],
    ["Mount Vinson", 4892], ["Mont Blanc", 4806], ["Matterhorn", 4478], ["Mount Whitney", 4421], ["Mount Rainier", 4392],
    ["Mount Fuji", 3776], ["Mount Olympus", 2917], ["Mount Kosciuszko", 2228],
  ].map(([name, value]) => ({ name: name as string, value: value as number, unit: "m" })),
};

export const RIVERS: FactSet = {
  id: "rivers",
  measure: "length in kilometres",
  comparative: "longer",
  source: "Commonly cited river lengths",
  facts: [
    ["Nile", 6650], ["Amazon", 6400], ["Yangtze", 6300], ["Mississippi-Missouri", 6275], ["Yenisei", 5539],
    ["Yellow River", 5464], ["Ob-Irtysh", 5410], ["Parana", 4880], ["Congo", 4700], ["Amur", 4444],
    ["Lena", 4400], ["Mekong", 4350], ["Mackenzie", 4241], ["Niger", 4200], ["Volga", 3531],
    ["Danube", 2850], ["Rio Grande", 3051], ["Rhine", 1233], ["Thames", 346], ["Colorado", 2330],
  ].map(([name, value]) => ({ name: name as string, value: value as number, unit: "km" })),
};

export const SAMPLE_FACT_SETS: FactSet[] = [US_CITIES, MOUNTAINS, RIVERS];
