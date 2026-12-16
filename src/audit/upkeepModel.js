// upkeepModel.js
//
// Works out, for one nation, (1) which cities have no power and why, and (2)
// whether the nation holds enough raw materials to keep its power plants and
// factories running - counting what its own mines make.
//
// This is an ESTIMATE built from the game's published rules (it is not a number
// the game gives us), so it is written to be easy to check against /resource_alerts
// check and easy to correct in one place (the constants below).
//
// THE RULES USED (per turn; a turn is 2 hours, a day is 12 turns)
//   Power plants burn fuel for the infrastructure they power:
//       coal / oil plant : 0.1 per 100 infrastructure   (plant powers up to 500)
//       nuclear plant    : 0.2 uranium per 1,000 infra  (plant powers up to 2,000)
//       wind plant       : no fuel                      (plant powers up to 250)
//   Factories (they only run in a POWERED city) use, each per turn:
//       oil refinery        0.25 oil               (x2 with Emergency Gasoline Reserve)
//       steel mill          0.25 iron + 0.25 coal  (x1.36 with Ironworks)
//       aluminum refinery   0.25 bauxite           (x1.36 with Bauxiteworks)
//       munitions factory   0.5 lead               (Arms Stockpile does NOT raise lead use)
//     and the 2nd-5th factory of the same kind in a city each add +12.5% (so up to +50%),
//     which raises the materials they use as well as what they make.
//   Mines make 0.25 per turn each (no power needed), and the 2nd and later mine of
//     a kind in a city add up to +50% in total (max 10 per city; uranium max 5).
//     The Uranium Enrichment Program doubles uranium mined.
//   Money: every one of these buildings also costs money each day (listed in MONEY_UPKEEP_PER_DAY),
//     whether or not its city has power. The bot can see cash on hand but not tax income, so
//     income is NOT counted: the money row says "cash on hand vs the daily upkeep of the nation's
//     power plants, mines and factories".
//   Food: people and soldiers eat it, farms make it.
//     eaten per day  = for each city (population split evenly across the cities):
//                        pop^2 / 125,000,000  +  (pop x ageFactor - pop) / 850
//                        where ageFactor = 1 + ln(age in days) / 15   (the nation's age is used)
//                      + soldiers / 750   (soldiers / 500 while the nation is at war)
//     made per turn  = farms x (land / 500)   (land / 400 with Mass Irrigation)
//                      x the farm stacking bonus (up to +50% at 20 farms)   x 0.5 in Antarctica
//     NOT counted (the bot can't see them): the seasons (farm output swings about +/-20%),
//     global radiation, and the Arable Land Agency. So food is the roughest of the estimates.
//   A nation on Vacation Mode neither makes nor uses anything.

const TURNS_PER_DAY = 12;

const RAW = ["coal", "oil", "uranium", "iron", "bauxite", "lead"];
const LABELS = { coal: "Coal", oil: "Oil", uranium: "Uranium", iron: "Iron", bauxite: "Bauxite", lead: "Lead" };

const MINE_FIELD = { coal: "coal_mine", oil: "oil_well", uranium: "uranium_mine", iron: "iron_mine", bauxite: "bauxite_mine", lead: "lead_mine" };
const MINE_MAX = { coal: 10, oil: 10, uranium: 5, iron: 10, bauxite: 10, lead: 10 };
const MINE_RATE = 0.25;

const PLANT_CAPACITY = { coal_power: 500, oil_power: 500, nuclear_power: 2000, wind_power: 250 };

// Money upkeep per building per day (from the game's published building costs).
const MONEY_UPKEEP_PER_DAY = {
  coal_power: 1200, oil_power: 1800, nuclear_power: 10500, wind_power: 500,
  coal_mine: 400, oil_well: 600, uranium_mine: 5000, iron_mine: 1600, bauxite_mine: 1600, lead_mine: 1500,
  oil_refinery: 4000, steel_mill: 4000, aluminum_refinery: 2500, munitions_factory: 3500
};

// The national projects that change how much is used or made.
const PROJECT_KEYS = ["iron_works", "bauxite_works", "emergency_gasoline_reserve", "uranium_enrichment_program", "mass_irrigation"];

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

// Bonus for having several of the same factory in a city: +12.5% for each one after the first.
function factoryBonus(count) {
  return count <= 0 ? 0 : 1 + 0.125 * (Math.min(count, 5) - 1);
}

// Bonus for having several of the same mine in a city: up to +50% at the maximum.
function mineBonus(count, max) {
  return count <= 1 ? 1 : 1 + (0.5 * (Math.min(count, max) - 1)) / (max - 1);
}

// Bonus for having several farms in a city: up to +50% at the maximum of 20.
function farmBonus(count) {
  return count <= 1 ? 1 : 1 + (0.5 * (Math.min(count, 20) - 1)) / 19;
}

// Food: what the nation eats against what its farms make. Returns null if the
// population isn't known (then food simply isn't checked).
function foodEntry(nation, flags, cities, warnTurns) {
  const population = Number(nation.population);
  if (!(population > 0) || cities.length === 0) return null;

  const perCity = population / cities.length;
  const born = nation.date ? new Date(nation.date).getTime() : NaN;
  const ageDays = Number.isFinite(born) ? Math.max(1, (Date.now() - born) / 86400000) : 1;
  const ageFactor = 1 + Math.max(Math.log(ageDays) / 15, 0);
  const civilians = cities.length * ((perCity * perCity) / 125000000 + (perCity * ageFactor - perCity) / 850);
  const atWar = (nation.offensive_wars || []).length + (nation.defensive_wars || []).length > 0;
  const soldiers = num(nation.soldiers) / (atWar ? 500 : 750);
  const usePerDay = civilians + soldiers;

  let perTurn = 0;
  for (const city of cities) {
    const farms = num(city.farm);
    if (farms > 0) perTurn += farms * (num(city.land) / (flags.mass_irrigation ? 400 : 500)) * farmBonus(farms);
  }
  if (String(nation.continent || "").toLowerCase().startsWith("an")) perTurn *= 0.5; // Antarctica
  const supplyPerDay = perTurn * TURNS_PER_DAY;

  const stock = readableStock(nation.food) ? nation.food : null;
  const entry = { key: "food", label: "Food", stock, supplyPerDay, usePerDay, netPerDay: supplyPerDay - usePerDay, runwayDays: null, short: false };
  if (stock !== null && entry.netPerDay < -1e-9) {
    entry.runwayDays = stock / -entry.netPerDay;
    entry.short = entry.runwayDays * TURNS_PER_DAY < warnTurns;
  }
  return entry;
}

// Is a stock figure usable? (The game hides figures it won't show us.)
function readableStock(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// Why is this city without power? A best guess to help whoever fixes it.
function powerCause(city, nation) {
  const coal = num(city.coal_power);
  const oil = num(city.oil_power);
  const nuclear = num(city.nuclear_power);
  const wind = num(city.wind_power);
  const capacity = coal * 500 + oil * 500 + nuclear * 2000 + wind * 250;
  const infra = num(city.infrastructure);

  if (capacity === 0) return "no power plant built";
  if (infra > capacity) return `plants only cover ${Math.floor(capacity).toLocaleString("en-US")} of ${Math.round(infra).toLocaleString("en-US")} infrastructure`;
  const dry = [];
  if (coal > 0 && readableStock(nation.coal) && nation.coal < 1) dry.push("coal");
  if (oil > 0 && readableStock(nation.oil) && nation.oil < 1) dry.push("oil");
  if (nuclear > 0 && readableStock(nation.uranium) && nation.uranium < 1) dry.push("uranium");
  if (dry.length > 0) return `out of ${dry.join(" and ")}`;
  return "cause unclear";
}

// nation: a nation object with `cities` and the six raw stocks.
// flags: { iron_works, bauxite_works, emergency_gasoline_reserve, uranium_enrichment_program } (booleans)
// warnDays: warn when a material will run out in less than this many days.
// moneyWarnDays: the same for cash on hand against the daily money upkeep (default 1 day).
function analyseNation(nation, flags, warnDays, moneyWarnDays = 1) {
  const f = flags || {};
  const supply = Object.fromEntries(RAW.map((r) => [r, 0]));
  const use = Object.fromEntries(RAW.map((r) => [r, 0]));
  const unpowered = [];
  const cities = nation.cities || [];
  let moneyPerDay = 0;

  for (const city of cities) {
    const powered = city.powered !== false; // only an explicit "false" counts as unpowered
    if (!powered) unpowered.push({ id: city.id, name: city.name, cause: powerCause(city, nation) });

    // Money upkeep is paid for every building, powered or not.
    for (const [field, cost] of Object.entries(MONEY_UPKEEP_PER_DAY)) moneyPerDay += num(city[field]) * cost;

    // Mines work without power.
    for (const raw of RAW) {
      const count = num(city[MINE_FIELD[raw]]);
      if (count > 0) {
        const boost = raw === "uranium" && f.uranium_enrichment_program ? 2 : 1;
        supply[raw] += count * MINE_RATE * mineBonus(count, MINE_MAX[raw]) * boost;
      }
    }
    if (!powered) continue; // nothing here runs without power

    // Power plants burn fuel for the infrastructure they power (shared out by plant size).
    const infra = num(city.infrastructure);
    const capacity = Object.entries(PLANT_CAPACITY).reduce((sum, [field, size]) => sum + num(city[field]) * size, 0);
    if (capacity > 0 && infra > 0) {
      const share = (field) => (infra * num(city[field]) * PLANT_CAPACITY[field]) / capacity;
      use.coal += (0.1 * share("coal_power")) / 100;
      use.oil += (0.1 * share("oil_power")) / 100;
      use.uranium += (0.2 * share("nuclear_power")) / 1000;
    }

    // Factories.
    const refineries = num(city.oil_refinery);
    const steel = num(city.steel_mill);
    const aluminum = num(city.aluminum_refinery);
    const munitions = num(city.munitions_factory);
    use.oil += refineries * 0.25 * factoryBonus(refineries) * (f.emergency_gasoline_reserve ? 2 : 1);
    use.iron += steel * 0.25 * factoryBonus(steel) * (f.iron_works ? 1.36 : 1);
    use.coal += steel * 0.25 * factoryBonus(steel) * (f.iron_works ? 1.36 : 1);
    use.bauxite += aluminum * 0.25 * factoryBonus(aluminum) * (f.bauxite_works ? 1.36 : 1);
    use.lead += munitions * 0.5 * factoryBonus(munitions);
  }

  const warnTurns = Math.max(1, num(warnDays) * TURNS_PER_DAY);
  const materials = [];
  let hidden = 0;
  for (const raw of RAW) {
    const stock = nation[raw];
    const net = supply[raw] - use[raw]; // per turn; negative = the nation is using more than it makes
    const entry = {
      key: raw,
      label: LABELS[raw],
      stock: readableStock(stock) ? stock : null,
      supplyPerDay: supply[raw] * TURNS_PER_DAY,
      usePerDay: use[raw] * TURNS_PER_DAY,
      netPerDay: net * TURNS_PER_DAY,
      runwayDays: null,
      short: false
    };
    if (entry.stock === null) {
      if (use[raw] > supply[raw] + 1e-9) hidden += 1; // would matter, but we can't see the stock
    } else if (net < -1e-9) {
      entry.runwayDays = entry.stock / (-net * TURNS_PER_DAY);
      entry.short = entry.stock / -net < warnTurns;
    }
    materials.push(entry);
  }

  // Food (only if the population is known).
  const food = foodEntry(nation, f, cities, warnTurns);
  if (food) {
    materials.push(food);
    if (food.stock === null && food.netPerDay < 0) hidden += 1;
  }

  // Money: cash on hand against the daily upkeep of the production buildings.
  const cash = nation.money;
  const moneyEntry = {
    key: "money",
    label: "Money",
    unit: "$",
    stock: readableStock(cash) ? cash : null,
    supplyPerDay: 0,
    usePerDay: moneyPerDay,
    netPerDay: -moneyPerDay,
    runwayDays: null,
    short: false
  };
  if (moneyPerDay > 0) {
    if (moneyEntry.stock === null) hidden += 1;
    else {
      moneyEntry.runwayDays = moneyEntry.stock / moneyPerDay;
      moneyEntry.short = moneyEntry.runwayDays < Math.max(1 / TURNS_PER_DAY, num(moneyWarnDays));
    }
  }
  materials.push(moneyEntry);

  return {
    vacation: num(nation.vacation_mode_turns) > 0,
    unpowered,
    materials,
    shortages: materials.filter((m) => m.short),
    hidden,
    foodChecked: !!food
  };
}

function formatRunway(days) {
  if (days === null || days === undefined) return "";
  if (days < 1 / TURNS_PER_DAY) return "already out";
  if (days < 1) return `lasts ~${Math.max(1, Math.round(days * 24))}h`;
  return `lasts ~${days.toFixed(1)} days`;
}

const fmt = (value) => Number(value).toLocaleString("en-US", { maximumFractionDigits: 1 });

// An amount in the right form for a row: "$1,200,000" for money, "1,200" for materials.
const fmtAmount = (entry, value) => (entry.unit === "$" ? `$${Math.round(Number(value)).toLocaleString("en-US")}` : fmt(value));

module.exports = { farmBonus, analyseNation, formatRunway, fmt, fmtAmount, MONEY_UPKEEP_PER_DAY, powerCause, factoryBonus, mineBonus, RAW, LABELS, PROJECT_KEYS, TURNS_PER_DAY };
