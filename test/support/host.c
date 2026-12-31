/* Runs the plugin offline. Usage: host plugin.so rate block in-place < input > output
 * input: int32 event count, events { int32 frame, port; float value }, then stereo float frames. */
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>

struct descriptor {
	unsigned long id; const char *label; int properties; const char *name, *maker, *copyright;
	unsigned long port_count; const int *ports; const char *const *port_names;
	const void *ranges; void *data;
	void *(*instantiate)(const struct descriptor *, unsigned long);
	void (*connect_port)(void *, unsigned long, float *);
	void (*activate)(void *);
	void (*run)(void *, unsigned long);
	void (*run_adding)(void *, unsigned long);
	void (*set_run_adding_gain)(void *, float);
	void (*deactivate)(void *);
	void (*cleanup)(void *);
};
struct event { int frame, port; float value; };

int main(int argc, char **argv)
{
	if (argc != 5) return 2;
	void *lib = dlopen(argv[1], RTLD_NOW);
	if (!lib) { fprintf(stderr, "%s\n", dlerror()); return 1; }
	const struct descriptor *(*get)(unsigned long) = dlsym(lib, "ladspa_descriptor");
	const struct descriptor *d = get(0);
	const int block = atoi(argv[3]), in_place = atoi(argv[4]);
	float control[256] = { 0 }, buf[4][8192], frame[2];
	int events, next = 0, pos = 0, n;
	if (fread(&events, 4, 1, stdin) != 1) return 1;
	struct event *ev = calloc(events + 1, sizeof(*ev));
	if (fread(ev, sizeof(*ev), events, stdin) != (size_t)events) return 1;

	void *h = d->instantiate(d, atoi(argv[2]));
	for (unsigned long p = 0; p < d->port_count; p++)
		d->connect_port(h, p, p < 4 ? buf[in_place ? p % 2 : p] : &control[p]);
	for (; next < events && ev[next].frame <= 0; next++)
		control[ev[next].port] = ev[next].value;
	d->activate(h);
	do {
		for (; next < events && ev[next].frame <= pos; next++)
			control[ev[next].port] = ev[next].value;
		for (n = 0; n < block && fread(frame, 4, 2, stdin) == 2; n++) {
			buf[0][n] = frame[0];
			buf[1][n] = frame[1];
		}
		d->run(h, n);
		for (int i = 0; i < n; i++) {
			frame[0] = buf[in_place ? 0 : 2][i];
			frame[1] = buf[in_place ? 1 : 3][i];
			fwrite(frame, 4, 2, stdout);
		}
		pos += n;
	} while (n == block);
	d->cleanup(h);
	return 0;
}
