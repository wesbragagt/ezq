/* EZQ equalizer: a stereo LADSPA plugin with 10 parametric bands.
 *
 * Every band is a trapezoidal state variable filter. Its state norm cannot grow
 * without input for any g > 0 and k > 0, even when both change on every sample,
 * so parameters can move freely and the history is always kept.
 * All band types share that structure and differ only in the mix (m0, m1, m2),
 * so a type change is a crossfade of coefficients, not a second filter. */
#include <math.h>
#include <stdlib.h>
#include <string.h>

/* The part of the LADSPA 1.1 ABI that this plugin uses. */
typedef struct { int hints; float lower, upper; } PortRange;
typedef struct Descriptor {
	unsigned long unique_id;
	const char *label;
	int properties;
	const char *name, *maker, *copyright;
	unsigned long port_count;
	const int *ports;
	const char *const *port_names;
	const PortRange *ranges;
	void *implementation_data;
	void *(*instantiate)(const struct Descriptor *, unsigned long);
	void (*connect_port)(void *, unsigned long, float *);
	void (*activate)(void *);
	void (*run)(void *, unsigned long);
	void (*run_adding)(void *, unsigned long);
	void (*set_run_adding_gain)(void *, float);
	void (*deactivate)(void *);
	void (*cleanup)(void *);
} Descriptor;

enum { HARD_RT = 4 };
enum { IN = 1, OUT = 2, CONTROL = 4, AUDIO = 8 };
enum { BOUNDED = 1 | 2, TOGGLED = 4, LOG = 16, INTEGER = 32,
       DEF_MIN = 0x40, DEF_0 = 0x200, DEF_1 = 0x240, DEF_440 = 0x2c0 };

#define BANDS 10
#define STEP 16 /* samples between coefficient targets; linear in between */
#define TAU 0.003 /* two poles of 3 ms settle in about 15 ms */

enum { PEAK, LOWSHELF, HIGHSHELF, LOWPASS, HIGHPASS, NOTCH, TYPES };
enum { IN_L, IN_R, OUT_L, OUT_R, PREAMP, BYPASS, FIRST_BAND };
enum { P_TYPE, P_FREQ, P_GAIN, P_Q, P_CHANNEL, P_ON, BAND_PORTS };
#define PORTS (FIRST_BAND + BANDS * BAND_PORTS)

typedef struct { double a, y; } Smooth;
typedef struct { double g, k, m0, m1, m2, wet[2]; } Coef;

typedef struct {
	Smooth freq, gain, q, type[TYPES], wet[2];
	Coef c, target, d;
	double s[2][2];
	int active;
} Band;

typedef struct {
	float *port[PORTS];
	double rate, alpha;
	Band band[BANDS];
	Smooth preamp, bypass;
	double pre, dpre, by, dby;
	int left; /* samples until the next coefficient target */
	int fresh;
} Eq;

static double clamp(double x, double lo, double hi, double def)
{
	return x >= lo ? (x <= hi ? x : hi) : (x < lo ? lo : def); /* NaN gives def */
}

/* Moves towards x and returns 1 until it arrives. */
static int step(Smooth *s, double x, double alpha, double eps)
{
	if (s->y == x && s->a == x)
		return 0;
	s->a += alpha * (x - s->a);
	s->y += alpha * (s->a - s->y);
	if (fabs(x - s->a) < eps && fabs(x - s->y) < eps)
		s->a = s->y = x;
	return 1;
}

static void snap(Smooth *s, double x) { s->a = s->y = x; }

static double db(double x) { return exp(x * 0.11512925464970228); }

/* Must match coefficients() in src/shared/eq.js. */
static Coef coefficients(const Band *b, double rate)
{
	const double f = fmin(exp(b->freq.y) / rate, 0.49);
	const double g = tan(3.14159265358979323846 * f), k = exp(-b->q.y);
	const double A = db(b->gain.y * 0.5), root = sqrt(A), A2 = A * A;
	const double set[TYPES][5] = {
		[PEAK] = { g, k / A, 1, (A2 - 1) * k / A, 0 },
		[LOWSHELF] = { g / root, k, 1, (A - 1) * k, A2 - 1 },
		[HIGHSHELF] = { g * root, k, A2, (1 - A) * A * k, 1 - A2 },
		[LOWPASS] = { g, k, 0, 0, 1 },
		[HIGHPASS] = { g, k, 1, -k, -1 },
		[NOTCH] = { g, k, 1, -k, 0 },
	};
	double c[5] = { 0 };
	for (int t = 0; t < TYPES; t++)
		for (int i = 0; i < 5; i++)
			c[i] += b->type[t].y * set[t][i];
	return (Coef){ c[0], c[1], c[2], c[3], c[4], { b->wet[0].y, b->wet[1].y } };
}

static void update_band(Eq *e, Band *b, float *const *port)
{
	const int type = (int)(clamp(*port[P_TYPE], 0, TYPES - 1, PEAK) + 0.5);
	const int channel = (int)(clamp(*port[P_CHANNEL], 0, 2, 0) + 0.5);
	const int on = *port[P_ON] > 0.5f;
	const double freq = log(clamp(*port[P_FREQ], 20, 20000, 1000));
	const double gain = clamp(*port[P_GAIN], -24, 24, 0);
	const double q = log(clamp(*port[P_Q], 0.1, 18, 1));
	const double wet[2] = { on && channel != 2, on && channel != 1 };

	if (b->active && !on && b->c.wet[0] == 0 && b->c.wet[1] == 0)
		b->active = 0;
	if (!b->active) {
		if (!on)
			return;
		/* Nothing of this band is audible yet, so only its level has to fade. */
		snap(&b->freq, freq);
		snap(&b->gain, gain);
		snap(&b->q, q);
		for (int t = 0; t < TYPES; t++)
			snap(&b->type[t], t == type);
		snap(&b->wet[0], e->fresh ? wet[0] : 0);
		snap(&b->wet[1], e->fresh ? wet[1] : 0);
		memset(b->s, 0, sizeof(b->s));
		b->c = b->target = coefficients(b, e->rate);
		b->active = 1;
	}

	int moving = step(&b->freq, freq, e->alpha, 1e-6);
	moving |= step(&b->gain, gain, e->alpha, 1e-5);
	moving |= step(&b->q, q, e->alpha, 1e-6);
	for (int t = 0; t < TYPES; t++)
		moving |= step(&b->type[t], t == type, e->alpha, 1e-6);
	for (int ch = 0; ch < 2; ch++)
		moving |= step(&b->wet[ch], wet[ch], e->alpha, 1e-6);

	if (moving)
		b->target = coefficients(b, e->rate);
	const double *to = (const double *)&b->target, *from = (const double *)&b->c;
	for (unsigned i = 0; i < sizeof(Coef) / sizeof(double); i++)
		((double *)&b->d)[i] = (to[i] - from[i]) / STEP;
}

static void next_target(Eq *e)
{
	const double preamp = clamp(*e->port[PREAMP], -24, 12, 0);
	const double bypass = *e->port[BYPASS] > 0.5f;

	if (e->fresh) {
		snap(&e->preamp, preamp);
		snap(&e->bypass, bypass);
		e->pre = db(preamp);
		e->by = bypass;
	}
	step(&e->preamp, preamp, e->alpha, 1e-5);
	step(&e->bypass, bypass, e->alpha, 1e-6);
	e->dpre = (db(e->preamp.y) - e->pre) / STEP;
	e->dby = (e->bypass.y - e->by) / STEP;
	for (int i = 0; i < BANDS; i++)
		update_band(e, &e->band[i], &e->port[FIRST_BAND + i * BAND_PORTS]);
	e->fresh = 0;
	e->left = STEP;
}

static void run_band(Band *b, double x[STEP][2], int n)
{
	Coef c = b->c;
	const Coef d = b->d;

	for (int i = 0; i < n; i++) {
		c.g += d.g; c.k += d.k; c.m0 += d.m0; c.m1 += d.m1; c.m2 += d.m2;
		const double a1 = 1 / (1 + c.g * (c.g + c.k)), a2 = c.g * a1, a3 = c.g * a2;
		for (int ch = 0; ch < 2; ch++) {
			double *s = b->s[ch];
			const double v0 = x[i][ch], v3 = v0 - s[1];
			const double v1 = a1 * s[0] + a2 * v3, v2 = s[1] + a2 * s[0] + a3 * v3;
			s[0] = 2 * v1 - s[0];
			s[1] = 2 * v2 - s[1];
			c.wet[ch] += d.wet[ch];
			x[i][ch] += c.wet[ch] * (c.m0 * v0 + c.m1 * v1 + c.m2 * v2 - v0);
		}
	}
	b->c = c;
	for (int ch = 0; ch < 2; ch++) /* a decaying tail must not reach denormals */
		for (int i = 0; i < 2; i++)
			if (fabs(b->s[ch][i]) < 1e-18)
				b->s[ch][i] = 0;
}

/* Drops denormals, and NaN or infinity, which would stay in the filter state forever. */
static double safe_input(float x)
{
	const float a = fabsf(x);
	return a > 1e-30f && a < 1e6f ? x : 0;
}

static void run(void *instance, unsigned long count)
{
	Eq *e = instance;

	for (unsigned long pos = 0; pos < count;) {
		if (e->left == 0)
			next_target(e);
		const int n = count - pos < (unsigned long)e->left ? (int)(count - pos) : e->left;
		double dry[STEP][2], x[STEP][2];

		for (int i = 0; i < n; i++) {
			e->pre += e->dpre;
			for (int ch = 0; ch < 2; ch++) {
				dry[i][ch] = safe_input(e->port[IN_L + ch][pos + i]);
				x[i][ch] = dry[i][ch] * e->pre;
			}
		}
		for (int b = 0; b < BANDS; b++)
			if (e->band[b].active)
				run_band(&e->band[b], x, n);
		for (int i = 0; i < n; i++) {
			e->by += e->dby;
			for (int ch = 0; ch < 2; ch++)
				e->port[OUT_L + ch][pos + i] =
					(float)(x[i][ch] + e->by * (dry[i][ch] - x[i][ch]));
		}
		pos += n;
		e->left -= n;
		if (e->left == 0) { /* land exactly on the target, without rounding drift */
			e->pre = db(e->preamp.y);
			e->by = e->bypass.y;
			for (int b = 0; b < BANDS; b++)
				e->band[b].c = e->band[b].target;
		}
	}
}

static void activate(void *instance)
{
	Eq *e = instance;
	memset(e->band, 0, sizeof(e->band));
	e->left = 0;
	e->fresh = 1;
}

static void *instantiate(const Descriptor *d, unsigned long rate)
{
	Eq *e = calloc(1, sizeof(*e));
	(void)d;
	if (e) {
		e->rate = rate;
		e->alpha = 1 - exp(-STEP / (rate * TAU));
		e->fresh = 1;
	}
	return e;
}

static void connect_port(void *instance, unsigned long port, float *data)
{
	if (port < PORTS)
		((Eq *)instance)->port[port] = data;
}

#define EACH_BAND(X) X(1) X(2) X(3) X(4) X(5) X(6) X(7) X(8) X(9) X(10)
#define KINDS(n) IN | CONTROL, IN | CONTROL, IN | CONTROL, IN | CONTROL, IN | CONTROL, IN | CONTROL,
#define NAMES(n) "type" #n, "freq" #n, "gain" #n, "q" #n, "channel" #n, "on" #n,
#define RANGES(n) \
	{ BOUNDED | INTEGER | DEF_MIN, 0, TYPES - 1 }, { BOUNDED | LOG | DEF_440, 20, 20000 }, \
	{ BOUNDED | DEF_0, -24, 24 }, { BOUNDED | LOG | DEF_1, 0.1f, 18 }, \
	{ BOUNDED | INTEGER | DEF_MIN, 0, 2 }, { TOGGLED | DEF_0, 0, 1 },

static const int port_kinds[PORTS] = {
	IN | AUDIO, IN | AUDIO, OUT | AUDIO, OUT | AUDIO, IN | CONTROL, IN | CONTROL, EACH_BAND(KINDS)
};
static const char *const port_names[PORTS] = {
	"in_l", "in_r", "out_l", "out_r", "preamp", "bypass", EACH_BAND(NAMES)
};
static const PortRange port_ranges[PORTS] = {
	{ 0 }, { 0 }, { 0 }, { 0 }, { BOUNDED | DEF_0, -24, 12 }, { TOGGLED | DEF_0, 0, 1 }, EACH_BAND(RANGES)
};

static const Descriptor descriptor = {
	.unique_id = 4553297, .label = "ezq_eq", .properties = HARD_RT,
	.name = "EZQ stereo equalizer", .maker = "EZQ", .copyright = "MIT",
	.port_count = PORTS, .ports = port_kinds, .port_names = port_names, .ranges = port_ranges,
	.instantiate = instantiate, .connect_port = connect_port,
	.activate = activate, .run = run, .cleanup = free,
};

__attribute__((visibility("default")))
const Descriptor *ladspa_descriptor(unsigned long index)
{
	return index == 0 ? &descriptor : NULL;
}
