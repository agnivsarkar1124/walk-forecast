// Compares the comfort models on synthetic ratings. Run: node evaluate_models.js
// Uses the same code as the website (preference-model.js).
const fs = require('fs');
const path = require('path');
const M = new Function(fs.readFileSync(path.join(__dirname, 'preference-model.js'), 'utf8') +
  ';return {curveModel, neuralModel, fitModel, featureVector, trainPersonalNet, personalPredict, PERSONAL_NET_RESTARTS}')();

const SEEDS = [1, 2, 3, 4, 5];
const SIZES = [10, 20, 60];
const NOISE_SD = 7;     // rating points of random noise on training ratings
const TEST_POINTS = 300;

const clip = v => Math.max(0, Math.min(100, v));
const peaked = (peak, cold, hot) => c =>
  95 - (c.feelsLike < peak ? cold : hot) * Math.abs(c.feelsLike - peak);
const weather = c => (c.feelsLike > 75 ? 0.25 * (c.humidity - 50) : 0) +
  0.8 * Math.max(0, c.windMph - 8) + 0.2 * c.precipProb;

// Hidden "true preferences". The last two are not single smooth peaks.
const PEOPLE = {
  'peak 55F': peaked(55, 2.5, 2.5),
  'peak 70F': peaked(70, 1.5, 2.5),
  'peak 80F': peaked(80, 2.5, 3),
  'cooler is better': c => 95 - 1.6 * (c.feelsLike - 50),
  'two comfort zones': c => Math.max(90 - 5 * Math.abs(c.feelsLike - 52), 90 - 5 * Math.abs(c.feelsLike - 85)),
  'wind matters when cold': c => peaked(68, 1.5, 2)(c) - (c.feelsLike < 60 ? 3 * c.windMph : 0),
};

function sample(truth, n, noise, rand) {
  const gauss = () => Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
  return Array.from({ length: n }, () => {
    const c = { feelsLike: 45 + 55 * rand(), humidity: 30 + 60 * rand(), windMph: 18 * rand(),
      precipProb: rand() < 0.7 ? 0 : 80 * rand(), precipIn: 0 };
    c.rating = clip(truth(c) - weather(c) + (noise ? noise * gauss() : 0));
    return c;
  });
}
const random = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const mae = (predict, test) => test.reduce((s, c) => s + Math.abs(predict(c) - c.rating), 0) / test.length;

const NAMES = ['average rating (baseline)', 'curve', 'neural network', 'selected by app'];
console.log(`Mean absolute error on noise-free test points (0-100 scale, lower is better).`);
console.log(`${SEEDS.length} random seeds per case.\n`);
for (const n of SIZES) {
  const total = NAMES.map(() => 0);
  console.log(`## ${n} ratings\n\n| True preference | ${NAMES.join(' | ')} |\n|---|---|---|---|---|`);
  for (const [i, [person, truth]] of Object.entries(PEOPLE).entries()) {
    const row = NAMES.map(() => 0);
    for (const seed of SEEDS) {
      const rand = random(seed * 7919 + i * 104729 + n);
      const train = sample(truth, n, NOISE_SD, rand);
      const test = sample(truth, TEST_POINTS, 0, rand);
      const mean = train.reduce((s, c) => s + c.rating, 0) / n;
      const fitted = model => {
        const p = M.fitModel(model, train, M.PERSONAL_NET_RESTARTS);
        return c => 100 * model.run(p, M.featureVector(c))[0];
      };
      const app = M.trainPersonalNet(train);
      [() => mean, fitted(M.curveModel), fitted(M.neuralModel), c => M.personalPredict(app, c)]
        .forEach((predict, k) => { row[k] += mae(predict, test) / SEEDS.length; });
    }
    row.forEach((v, k) => { total[k] += v / Object.keys(PEOPLE).length; });
    console.log(`| ${person} | ${row.map(v => v.toFixed(1)).join(' | ')} |`);
  }
  console.log(`| **all cases** | ${total.map(v => v.toFixed(1)).join(' | ')} |\n`);
}
