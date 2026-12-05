// Personal comfort model, shared by index.html and routes.html.
// ---------- Personal preference learning ----------
// Learns comfort (0-100) from the user's ratings of the weather. Two models, both
// written from scratch with hand-derived gradients: a small neural network and a
// few-parameter curve. Whichever predicts held-out ratings better is used.
const RATING_FEATURES = ['feelsLike', 'humidity', 'windMph', 'precipProb', 'precipIn'];
const PERSONAL_NET_HIDDEN = 8;
const PERSONAL_NET_EPOCHS = 2000;
const PERSONAL_NET_LR = 0.03;
const PERSONAL_NET_L2 = 0.001;  // weight decay (biases are not penalized)
const PERSONAL_NET_RESTARTS = 5;
const PERSONAL_NET_MIN_RATINGS = 3;
const MODEL_COMPARE_MIN_RATINGS = 10; // below this, use the curve without comparing
const FOLDS = 5;

// Fixed scaling, so a given temperature always means the same input value.
function featureVector(c) {
  return [(c.feelsLike - 70) / 20, (c.humidity - 60) / 25, (c.windMph - 8) / 8, c.precipProb / 50, c.precipIn * 5];
}
const sigmoid = z => 1 / (1 + Math.exp(-z));

// Weak starting assumption: comfort drops at very hot and very cold. Both models
// learn on top of this fixed curve (pre-sigmoid units). x0 is scaled temperature.
const PRIOR_CENTER_F = 68;
const PRIOR_WIDTH_F = 30;
const priorLogit = x0 => 1 - ((x0 * 20 + 70 - PRIOR_CENTER_F) / PRIOR_WIDTH_F) ** 2;

// Seeded random numbers: the same ratings always give the same model.
function makeRandom(seed) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

// Model 1: neural network, 5 inputs -> 8 tanh units -> 1 sigmoid output.
// Parameters are one flat array: W1 (H x 5), b1 (H), W2 (H), b2.
const H = PERSONAL_NET_HIDDEN, IN = RATING_FEATURES.length;
const neuralModel = {
  init: rand => Array.from({ length: H * (IN + 2) + 1 }, (_, j) =>
    j < H * IN ? rand() - 0.5 : j < H * (IN + 1) ? 2 * (rand() - 0.5) : j < H * (IN + 2) ? rand() - 0.5 : 0),
  decay: j => (j < H * IN || (j >= H * (IN + 1) && j < H * (IN + 2)) ? PERSONAL_NET_L2 : 0),
  // forward pass, plus d(pre-sigmoid output)/d(parameter) by the chain rule
  run(p, x) {
    const grad = new Array(p.length).fill(0);
    let z = p[p.length - 1] + priorLogit(x[0]);
    for (let j = 0; j < H; j++) {
      let a = p[H * IN + j];
      for (let k = 0; k < IN; k++) a += p[j * IN + k] * x[k];
      const h = Math.tanh(a), w2 = p[H * (IN + 1) + j], back = w2 * (1 - h * h);
      z += w2 * h;
      for (let k = 0; k < IN; k++) grad[j * IN + k] = back * x[k];
      grad[H * IN + j] = back;
      grad[H * (IN + 1) + j] = h;
    }
    grad[p.length - 1] = 1;
    return [sigmoid(z), grad];
  },
};

// Model 2: a few-parameter curve. A learned temperature peak, separate falloff
// on the cold and hot sides, and straight-line humidity, wind and rain effects.
const curveModel = {
  init: rand => [1, 2 * (rand() - 0.5), 0.7, 0.7, 0, 0, 0, 0],
  decay: j => (j >= 4 ? 0.001 : 0),
  run(p, x) {
    const d = x[0] - p[1], cold = d < 0, a = cold ? p[2] : p[3];
    const z = priorLogit(x[0]) + p[0] - a * a * d * d + p[4] * x[1] + p[5] * x[2] + p[6] * x[3] + p[7] * x[4];
    return [sigmoid(z), [1, 2 * a * a * d, cold ? -2 * a * d * d : 0, cold ? 0 : -2 * a * d * d, x[1], x[2], x[3], x[4]]];
  },
};

// Full-batch Adam on squared error plus L2.
function trainAdam(model, X, Y, rand) {
  const p = model.init(rand), m = p.map(() => 0), v = p.map(() => 0);
  for (let t = 1; t <= PERSONAL_NET_EPOCHS; t++) {
    const g = p.map((w, j) => 2 * model.decay(j) * w);
    for (let i = 0; i < X.length; i++) {
      const [y, grad] = model.run(p, X[i]);
      const k = 2 * (y - Y[i]) * y * (1 - y) / X.length;
      for (let j = 0; j < p.length; j++) g[j] += k * grad[j];
    }
    const c1 = 1 - 0.9 ** t, c2 = 1 - 0.999 ** t;
    for (let j = 0; j < p.length; j++) {
      m[j] = 0.9 * m[j] + 0.1 * g[j];
      v[j] = 0.999 * v[j] + 0.001 * g[j] * g[j];
      p[j] -= PERSONAL_NET_LR * (m[j] / c1) / (Math.sqrt(v[j] / c2) + 1e-8);
    }
  }
  return p;
}

// Best of several random starts, judged by the objective being minimized.
function fitModel(model, ratings, restarts) {
  const X = ratings.map(featureVector), Y = ratings.map(r => r.rating / 100);
  const rand = makeRandom(12345);
  let best = null, bestLoss = Infinity;
  for (let r = 0; r < restarts; r++) {
    const p = trainAdam(model, X, Y, rand);
    const loss = X.reduce((s, x, i) => s + (model.run(p, x)[0] - Y[i]) ** 2, 0) / X.length +
      p.reduce((s, w, j) => s + model.decay(j) * w * w, 0);
    if (loss < bestLoss) { bestLoss = loss; best = p; }
  }
  return best;
}

// Average miss (in rating points) on ratings the model did not train on.
function heldOutError(model, ratings, restarts) {
  let total = 0;
  for (let f = 0; f < FOLDS; f++) {
    const p = fitModel(model, ratings.filter((_, i) => i % FOLDS !== f), restarts);
    ratings.forEach((r, i) => {
      if (i % FOLDS === f) total += Math.abs(100 * model.run(p, featureVector(r))[0] - r.rating);
    });
  }
  return total / ratings.length;
}

// Fits the personal model: the curve, or the neural network if it predicts
// held-out ratings better.
function trainPersonalNet(ratings) {
  if (ratings.length < PERSONAL_NET_MIN_RATINGS) return null;
  let type = 'curve', errors = null;
  if (ratings.length >= MODEL_COMPARE_MIN_RATINGS) {
    errors = { curve: heldOutError(curveModel, ratings, 2), network: heldOutError(neuralModel, ratings, 2) };
    if (errors.network < errors.curve) type = 'network';
  }
  const model = type === 'network' ? neuralModel : curveModel;
  return {
    type, errors,
    params: fitModel(model, ratings, PERSONAL_NET_RESTARTS),
    trainedOn: ratings.length,
    minRatedTemp: Math.min(...ratings.map(r => r.feelsLike)),
    maxRatedTemp: Math.max(...ratings.map(r => r.feelsLike)),
  };
}

// `conditions` needs a value for every key in RATING_FEATURES.
function personalPredict(net, conditions) {
  if (!net) return null;
  const model = net.type === 'network' ? neuralModel : curveModel;
  return Math.round(100 * model.run(net.params, featureVector(conditions))[0]);
}

// Grid search for the temperature the net predicts highest comfort at, holding
// humidity/wind/rain at fair-weather baseline values. Only searches the range of
// temperatures actually rated: beyond it the answer is extrapolation. A best
// value within 2°F of either end means the peak hasn't been found yet.
const FAIR_WEATHER_BASELINE = { humidity: 50, windMph: 5, precipProb: 0, precipIn: 0 };

function findIdealTemp(net) {
  if (!net) return null;
  const lo = Math.round(net.minRatedTemp), hi = Math.round(net.maxRatedTemp);
  let bestTemp = lo, bestScore = -1;
  for (let t = lo; t <= hi; t++) {
    const score = personalPredict(net, { feelsLike: t, ...FAIR_WEATHER_BASELINE });
    if (score > bestScore) { bestScore = score; bestTemp = t; }
  }
  const edge = lo === hi ? 'only' : bestTemp - lo <= 2 ? 'cold' : hi - bestTemp <= 2 ? 'hot' : null;
  return { idealTemp: bestTemp, idealScore: bestScore, edge, lo, hi };
}
