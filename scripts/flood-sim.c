/*
 * A small 2D flood model: the local-inertial approximation of the shallow water equations (Bates et al. 2010,
 * de Almeida et al. 2012), as in LISFLOOD-FP. It is here to produce illustrative depth, velocity and time-step
 * rasters from open data; it is not calibrated or validated, and GeoFlood Studio's own HEC-RAS outputs can replace
 * its results through the scenario catalog.
 *
 * Usage: flood-sim <config file>
 *
 * The config file holds "key value" lines:
 *   nx ny dx          grid size and cell size (m)
 *   dem               float32 raw file, nx*ny, row 0 = north; elevation (m)
 *   sea               uint8 raw file, 1 = open water whose level follows the boundary series
 *   t0 t1             simulated time span (s)
 *   level             text file of "time level" lines (s, m): the open-water level, linearly interpolated
 *   rain              text file of "time mm_per_hour" lines, piecewise constant (optional)
 *   sink              drainage capacity, mm/h, removed from wet land cells (optional)
 *   roof              uint8 raw file, 1 = building cell: rain there drains to the sewer, not the street (optional)
 *   init              float32 raw file, initial depth (m), for still water already standing at t0 (optional)
 *   manning           Manning's n (s/m^(1/3))
 *   frame_every       seconds between depth frames (0 = none)
 *   out               prefix for outputs: <out>.hmax, <out>.vmax, <out>.tmax (float32), <out>.frames (float32 * n)
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define G 9.81f
#define HMIN 0.001f      /* below this a face carries no flow */
#define HREPORT 0.10f    /* depth from which a cell's velocity counts toward its maximum */
#define THETA 0.8f       /* flux diffusion weight of de Almeida et al. (2012); 1 is the plain local-inertial scheme */

typedef struct { int n; double *t, *v; } Series;

static void die(const char *msg, const char *arg) { fprintf(stderr, "flood-sim: %s %s\n", msg, arg ? arg : ""); exit(1); }

static Series read_series(const char *path) {
    Series s = {0, NULL, NULL};
    FILE *f = fopen(path, "r");
    if (!f) die("cannot open", path);
    double t, v; int cap = 0;
    while (fscanf(f, "%lf %lf", &t, &v) == 2) {
        if (s.n == cap) { cap = cap ? cap * 2 : 64; s.t = realloc(s.t, cap * sizeof(double)); s.v = realloc(s.v, cap * sizeof(double)); }
        s.t[s.n] = t; s.v[s.n] = v; s.n++;
    }
    fclose(f);
    if (!s.n) die("empty series", path);
    return s;
}

static double interp(const Series *s, double t) {
    if (t <= s->t[0]) return s->v[0];
    for (int i = 1; i < s->n; i++) if (t <= s->t[i]) {
        double a = (t - s->t[i - 1]) / (s->t[i] - s->t[i - 1]);
        return s->v[i - 1] + a * (s->v[i] - s->v[i - 1]);
    }
    return s->v[s->n - 1];
}

static double step_value(const Series *s, double t) {
    double v = 0;
    for (int i = 0; i < s->n && s->t[i] <= t; i++) v = s->v[i];
    return v;
}

static void *read_raw(const char *path, size_t bytes) {
    FILE *f = fopen(path, "rb");
    if (!f) die("cannot open", path);
    void *buf = malloc(bytes);
    if (fread(buf, 1, bytes, f) != bytes) die("short file", path);
    fclose(f);
    return buf;
}

static void write_raw(const char *prefix, const char *ext, const void *buf, size_t bytes, const char *mode) {
    char path[1024];
    snprintf(path, sizeof path, "%s.%s", prefix, ext);
    FILE *f = fopen(path, mode);
    if (!f) die("cannot write", path);
    fwrite(buf, 1, bytes, f);
    fclose(f);
}

int main(int argc, char **argv) {
    if (argc != 2) die("usage: flood-sim", "<config>");
    FILE *cf = fopen(argv[1], "r");
    if (!cf) die("cannot open", argv[1]);
    int nx = 0, ny = 0; double dx = 0, t0 = 0, t1 = 0, sink = 0, manning = 0.035, frame_every = 0;
    char dem[1024] = "", sea[1024] = "", level[1024] = "", rain[1024] = "", out[1024] = "", roof[1024] = "", init[1024] = "";
    char key[64], val[1024];
    while (fscanf(cf, "%63s %1023s", key, val) == 2) {
        if (!strcmp(key, "nx")) nx = atoi(val); else if (!strcmp(key, "ny")) ny = atoi(val);
        else if (!strcmp(key, "dx")) dx = atof(val); else if (!strcmp(key, "t0")) t0 = atof(val);
        else if (!strcmp(key, "t1")) t1 = atof(val); else if (!strcmp(key, "sink")) sink = atof(val);
        else if (!strcmp(key, "manning")) manning = atof(val); else if (!strcmp(key, "frame_every")) frame_every = atof(val);
        else if (!strcmp(key, "dem")) strcpy(dem, val); else if (!strcmp(key, "sea")) strcpy(sea, val);
        else if (!strcmp(key, "level")) strcpy(level, val); else if (!strcmp(key, "rain")) strcpy(rain, val);
        else if (!strcmp(key, "out")) strcpy(out, val); else if (!strcmp(key, "roof")) strcpy(roof, val);
        else if (!strcmp(key, "init")) strcpy(init, val); else die("unknown key", key);
    }
    fclose(cf);
    if (nx <= 0 || ny <= 0 || dx <= 0 || !*dem || !*sea || !*level || !*out) die("incomplete config", argv[1]);

    size_t n = (size_t)nx * ny;
    float *z = read_raw(dem, n * sizeof(float));
    unsigned char *is_sea = read_raw(sea, n);
    Series lv = read_series(level), rn = {0, NULL, NULL};
    if (*rain) rn = read_series(rain);

    unsigned char *is_roof = *roof ? read_raw(roof, n) : calloc(n, 1);
    float *h = *init ? read_raw(init, n * sizeof(float)) : calloc(n, sizeof(float));
    float *hmax = calloc(n, sizeof(float)), *vmax = calloc(n, sizeof(float));
    float *tmax = malloc(n * sizeof(float));
    float *qx = calloc((size_t)(nx + 1) * ny, sizeof(float));   /* face i between cells i-1 and i, per row */
    float *qy = calloc((size_t)nx * (ny + 1), sizeof(float));   /* face j between rows j-1 and j, per column */
    float *qxo = malloc((size_t)(nx + 1) * ny * sizeof(float)), *qyo = malloc((size_t)nx * (ny + 1) * sizeof(float));
    /* The maxima start from the initial water: a cell that starts wet and drains peaks at time zero. */
    for (size_t i = 0; i < n; i++) {
        tmax[i] = NAN;
        if (!is_sea[i] && h[i] > 0) { hmax[i] = h[i]; tmax[i] = 0; }
    }

    char frames_path[1024];
    snprintf(frames_path, sizeof frames_path, "%s.frames", out);
    remove(frames_path);
    int frames = 0;
    double next_frame = t0;

    const float n2 = (float)(manning * manning), fdx = (float)dx;
    double t = t0; long steps = 0;
    for (;;) {
        /* a frame is the depth at its time: the first one at t0, before any step */
        if (frame_every > 0 && t >= next_frame - 1e-6) {
            float *frame = malloc(n * sizeof(float));
            for (size_t i = 0; i < n; i++) frame[i] = is_sea[i] ? 0.f : h[i];
            write_raw(out, "frames", frame, n * sizeof(float), "ab");
            free(frame);
            frames++;
            next_frame += frame_every;
        }
        if (t >= t1) break;
        /* open water follows the boundary level */
        float eta_b = (float)interp(&lv, t);
        float hdeep = 0;
        for (size_t i = 0; i < n; i++) {
            if (is_sea[i]) h[i] = fmaxf(eta_b - z[i], 0.f);
            if (h[i] > hdeep) hdeep = h[i];
        }
        double dt = 0.7 * dx / sqrt(G * fmax(hdeep, 0.1));
        if (frame_every > 0 && t + dt > next_frame && next_frame > t) dt = next_frame - t;
        if (t + dt > t1) dt = t1 - t;
        float fdt = (float)dt;

        /* fluxes across x faces (inner faces only: the domain edge is closed). The previous flux is blended with its
           neighbours' (de Almeida et al. 2012), which damps the checkerboard oscillation of the plain scheme in deep water. */
        memcpy(qxo, qx, (size_t)(nx + 1) * ny * sizeof(float));
        memcpy(qyo, qy, (size_t)nx * (ny + 1) * sizeof(float));
        for (int j = 0; j < ny; j++) for (int i = 1; i < nx; i++) {
            size_t a = (size_t)j * nx + i - 1, b = a + 1;
            float ea = z[a] + h[a], eb = z[b] + h[b];
            float hf = fmaxf(ea, eb) - fmaxf(z[a], z[b]);
            size_t f = (size_t)j * (nx + 1) + i;
            float *q = &qx[f];
            if (hf <= HMIN) { *q = 0; continue; }
            float qt = (i > 1 && i < nx - 1) ? THETA * qxo[f] + 0.5f * (1.f - THETA) * (qxo[f - 1] + qxo[f + 1]) : qxo[f];
            float qn = (qt - G * hf * fdt * (eb - ea) / fdx) / (1.f + G * fdt * n2 * fabsf(*q) / (hf * hf * cbrtf(hf)));
            /* never move more water than the upwind cell holds in one step */
            float lim = (qn > 0 ? h[a] : h[b]) * fdx / (4.f * fdt);
            *q = fmaxf(-lim, fminf(lim, qn));
        }
        for (int j = 1; j < ny; j++) for (int i = 0; i < nx; i++) {
            size_t a = (size_t)(j - 1) * nx + i, b = a + nx;
            float ea = z[a] + h[a], eb = z[b] + h[b];
            float hf = fmaxf(ea, eb) - fmaxf(z[a], z[b]);
            size_t f = (size_t)j * nx + i;
            float *q = &qy[f];
            if (hf <= HMIN) { *q = 0; continue; }
            float qt = (j > 1 && j < ny - 1) ? THETA * qyo[f] + 0.5f * (1.f - THETA) * (qyo[f - nx] + qyo[f + nx]) : qyo[f];
            float qn = (qt - G * hf * fdt * (eb - ea) / fdx) / (1.f + G * fdt * n2 * fabsf(*q) / (hf * hf * cbrtf(hf)));
            float lim = (qn > 0 ? h[a] : h[b]) * fdx / (4.f * fdt);
            *q = fmaxf(-lim, fminf(lim, qn));
        }

        /* continuity, rain and drainage */
        float rain_ms = rn.n ? (float)(step_value(&rn, t) / 1000.0 / 3600.0) : 0.f;
        float sink_ms = (float)(sink / 1000.0 / 3600.0);
        float now = (float)(t + dt - t0);
        for (int j = 0; j < ny; j++) for (int i = 0; i < nx; i++) {
            size_t c = (size_t)j * nx + i;
            if (is_sea[c]) continue;
            float in = qx[(size_t)j * (nx + 1) + i] - qx[(size_t)j * (nx + 1) + i + 1]
                     + qy[(size_t)j * nx + i] - qy[(size_t)(j + 1) * nx + i];
            float r = is_roof[c] ? 0.f : rain_ms - (h[c] > 0 ? sink_ms : 0.f);
            float hn = h[c] + fdt * (in / fdx + r);
            h[c] = hn > 0 ? hn : 0;
            if (h[c] > hmax[c]) { hmax[c] = h[c]; tmax[c] = now; }
            if (h[c] > HREPORT) {
                float u = 0.5f * (qx[(size_t)j * (nx + 1) + i] + qx[(size_t)j * (nx + 1) + i + 1]) / h[c];
                float v = 0.5f * (qy[(size_t)j * nx + i] + qy[(size_t)(j + 1) * nx + i]) / h[c];
                float s = sqrtf(u * u + v * v);
                if (s > vmax[c]) vmax[c] = s;
            }
        }
        t += dt; steps++;
        if (steps % 5000 == 0) fprintf(stderr, "  t=%.0f s of %.0f, dt=%.2f s, level %.2f m\n", t - t0, t1 - t0, dt, eta_b);
    }
    for (size_t i = 0; i < n; i++) if (is_sea[i]) { hmax[i] = 0; vmax[i] = 0; tmax[i] = NAN; }
    write_raw(out, "hmax", hmax, n * sizeof(float), "wb");
    write_raw(out, "vmax", vmax, n * sizeof(float), "wb");
    write_raw(out, "tmax", tmax, n * sizeof(float), "wb");
    printf("{\"steps\": %ld, \"frames\": %d}\n", steps, frames);
    return 0;
}
