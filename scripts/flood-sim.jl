# A small 2D flood model: the local-inertial approximation of the shallow water equations (Bates et al. 2010) with the
# flux weighting of de Almeida et al. (2012), as in LISFLOOD-FP. It produces illustrative depth, velocity and
# time-step rasters from open data; it is not calibrated or validated.
#
# Usage: julia --threads=auto scripts/flood-sim.jl <config file>
#
# The config file holds "key value" lines:
#   nx ny dx      grid size and cell size (m)
#   dem           float32 raw file, nx*ny, row 0 = north; elevation (m)
#   sea           uint8 raw file, 1 = open water whose level follows the boundary series
#   t0 t1         simulated time span (s)
#   level         text file of "time level" lines (s, m): the open-water level, linearly interpolated
#   rain          text file of "time mm_per_hour" lines, piecewise constant (optional)
#   sink          drainage capacity, mm/h, removed from wet land cells (optional)
#   roof          uint8 raw file, 1 = building cell: rain there drains to the sewer, not the street (optional)
#   init          float32 raw file, initial depth (m), for still water already standing at t0 (optional)
#   manning       Manning's n (s/m^(1/3))
#   frame_every   seconds between depth frames (0 = none)
#   out           prefix for outputs: <out>.hmax, <out>.vmax, <out>.tmax (float32), <out>.frames (float32 * n, the first at t0)
#
# Grids are stored row by row from the north, which is Julia's column-major order for an nx × ny matrix: z[i, j] is
# column i of row j. qx[i, j] is the flux across the face west of cell i (i = nx + 1 is the east edge), qy[i, j] the
# flux across the face north of cell j; both in m²/s, positive east and south.

const G = 9.81f0
const HMIN = 0.001f0     # below this a face carries no flow
const HREPORT = 0.10f0   # depth from which a cell's velocity counts toward its maximum
const THETA = 0.8f0      # flux diffusion weight of de Almeida et al. (2012); 1 is the plain local-inertial scheme

# A time series: linearly interpolated (levels) or a step function (rain).
series(path) = (rows = [parse.(Float64, split(l)) for l in eachline(path) if !isempty(strip(l))];
                (first.(rows), last.(rows)))
function interp((t, v), x)
    x <= t[1] && return v[1]
    k = searchsortedfirst(t, x)
    k > length(t) && return v[end]
    v[k-1] + (x - t[k-1]) / (t[k] - t[k-1]) * (v[k] - v[k-1])
end
step_value((t, v), x) = (k = searchsortedlast(t, x); k == 0 ? 0.0 : v[k])

readgrid(T, path, nx, ny) = (a = Matrix{T}(undef, nx, ny); read!(path, a); a)

# One face: the new flux from the old one, its neighbours along the flow (θ weighting), the water surface slope and
# friction, limited so that it never moves more water than the upwind cell holds in one step.
@inline function face(qt, qold, za, ha, zb, hb, n2, dt, dx)
    ea, eb = za + ha, zb + hb
    hf = max(ea, eb) - max(za, zb)
    hf <= HMIN && return 0f0
    qn = (qt - G * hf * dt * (eb - ea) / dx) / (1f0 + G * dt * n2 * abs(qold) / (hf * hf * cbrt(hf)))
    lim = (qn > 0 ? ha : hb) * dx / (4f0 * dt)
    clamp(qn, -lim, lim)
end

# The four stages of a time step. Each works one grid row at a time in its own function, and `rows` spreads the rows
# over the threads: keeping the loop body out of the threading closure lets the compiler optimize it as plain code.

"Run `f(j)` for every row `j` in `range`, on all threads."
rows(f, range) = Threads.nthreads() == 1 ? foreach(f, range) : (Threads.@threads :static for j in range; f(j); end)

"Set open water in row `j` to the boundary level; return the row's deepest water, which sets the time step."
function boundary_row!(h, z, sea, eta_b, j)
    m = 0f0
    @inbounds for i in axes(h, 1)
        sea[i, j] && (h[i, j] = max(eta_b - z[i, j], 0f0))
        m = max(m, h[i, j])
    end
    m
end

"Fluxes across the inner x faces of row `j` (the domain edge is closed), from the previous fluxes `qo`."
function xflux_row!(q, qo, z, h, n2, dt, dx, j)
    nx = size(h, 1)
    @inbounds for i in 2:nx
        qt = 2 < i < nx ? THETA * qo[i, j] + 0.5f0 * (1f0 - THETA) * (qo[i-1, j] + qo[i+1, j]) : qo[i, j]
        q[i, j] = face(qt, qo[i, j], z[i-1, j], h[i-1, j], z[i, j], h[i, j], n2, dt, dx)
    end
end

"Fluxes across the faces between rows `j - 1` and `j`."
function yflux_row!(q, qo, z, h, n2, dt, dx, j)
    ny = size(h, 2)
    @inbounds for i in axes(h, 1)
        qt = 2 < j < ny ? THETA * qo[i, j] + 0.5f0 * (1f0 - THETA) * (qo[i, j-1] + qo[i, j+1]) : qo[i, j]
        q[i, j] = face(qt, qo[i, j], z[i, j-1], h[i, j-1], z[i, j], h[i, j], n2, dt, dx)
    end
end

"Update the land depths of row `j` from the fluxes, rain and drainage, and keep the maxima of depth and speed."
function continuity_row!(h, hmax, vmax, tmax, qx, qy, sea, roof, rain, sink, dt, dx, now, j)
    @inbounds for i in axes(h, 1)
        sea[i, j] && continue
        inflow = qx[i, j] - qx[i+1, j] + qy[i, j] - qy[i, j+1]
        r = roof[i, j] ? 0f0 : rain - (h[i, j] > 0 ? sink : 0f0)
        hn = h[i, j] + dt * (inflow / dx + r)
        hn = hn > 0 ? hn : 0f0
        h[i, j] = hn
        hn > hmax[i, j] && (hmax[i, j] = hn; tmax[i, j] = now)
        if hn > HREPORT
            u = 0.5f0 * (qx[i, j] + qx[i+1, j]) / hn
            v = 0.5f0 * (qy[i, j] + qy[i, j+1]) / hn
            vmax[i, j] = max(vmax[i, j], sqrt(u * u + v * v))
        end
    end
end

readmask(path, nx, ny) = Matrix{Bool}(readgrid(UInt8, path, nx, ny) .!= 0)

function simulate(cfg)
    nx, ny, dx = parse(Int, cfg["nx"]), parse(Int, cfg["ny"]), parse(Float64, cfg["dx"])
    t0, t1 = parse(Float64, cfg["t0"]), parse(Float64, cfg["t1"])
    sink = Float32(parse(Float64, get(cfg, "sink", "0")) / 1000 / 3600)    # mm/h to m/s
    n2 = Float32(parse(Float64, get(cfg, "manning", "0.035"))^2)
    frame_every = parse(Float64, get(cfg, "frame_every", "0"))
    out = cfg["out"]
    z = readgrid(Float32, cfg["dem"], nx, ny)
    sea = readmask(cfg["sea"], nx, ny)
    roof = haskey(cfg, "roof") ? readmask(cfg["roof"], nx, ny) : zeros(Bool, nx, ny)
    h = haskey(cfg, "init") ? readgrid(Float32, cfg["init"], nx, ny) : zeros(Float32, nx, ny)
    level = series(cfg["level"])
    rain = haskey(cfg, "rain") ? series(cfg["rain"]) : ([0.0], [0.0])

    hmax, vmax, tmax = zeros(Float32, nx, ny), zeros(Float32, nx, ny), fill(NaN32, nx, ny)
    # The maxima start from the initial water: a cell that starts wet and drains peaks at time zero.
    startwet = .!sea .& (h .> 0)
    hmax[startwet] .= h[startwet]; tmax[startwet] .= 0f0
    qx, qy = zeros(Float32, nx + 1, ny), zeros(Float32, nx, ny + 1)
    qxo, qyo = similar(qx), similar(qy)
    rowmax = zeros(Float32, ny)
    fdx = Float32(dx)
    isfile("$out.frames") && rm("$out.frames")
    frames, next_frame, t, steps = 0, t0, t0, 0

    while true
        # A frame is the depth at its time: the first one at t0, before any step.
        if frame_every > 0 && t >= next_frame - 1e-6
            open(io -> write(io, ifelse.(sea, 0f0, h)), "$out.frames", "a")
            frames += 1
            next_frame += frame_every
        end
        t >= t1 && break
        eta_b = Float32(interp(level, t))
        rows(j -> rowmax[j] = boundary_row!(h, z, sea, eta_b, j), 1:ny)
        hdeep = maximum(rowmax)
        dt = 0.7 * dx / sqrt(Float64(G) * max(Float64(hdeep), 0.1))
        frame_every > 0 && t + dt > next_frame > t && (dt = next_frame - t)
        dt = min(dt, t1 - t)
        copyto!(qxo, qx); copyto!(qyo, qy)
        fdt, now = Float32(dt), Float32(t + dt - t0)
        rows(j -> xflux_row!(qx, qxo, z, h, n2, fdt, fdx, j), 1:ny)
        rows(j -> yflux_row!(qy, qyo, z, h, n2, fdt, fdx, j), 2:ny)
        rain_ms = Float32(step_value(rain, t) / 1000 / 3600)
        rows(j -> continuity_row!(h, hmax, vmax, tmax, qx, qy, sea, roof, rain_ms, sink, fdt, fdx, now, j), 1:ny)
        t += dt; steps += 1
        steps % 5000 == 0 && println(stderr, "  t=$(round(Int, t - t0)) s of $(round(Int, t1 - t0)), dt=$(round(dt, digits=2)) s, level $(round(eta_b, digits=2)) m")
    end
    hmax[sea] .= 0; vmax[sea] .= 0; tmax[sea] .= NaN32
    write("$out.hmax", hmax); write("$out.vmax", vmax); write("$out.tmax", tmax)
    println("{\"steps\": $steps, \"frames\": $frames, \"threads\": $(Threads.nthreads())}")
end

function main(args)
    length(args) == 1 || error("usage: julia --threads=auto flood-sim.jl <config>")
    cfg = Dict(String(k) => String(v) for (k, v) in (split(l, limit=2) for l in eachline(args[1]) if !isempty(strip(l))))
    for key in keys(cfg)
        key in ("nx", "ny", "dx", "dem", "sea", "t0", "t1", "level", "rain", "sink", "roof", "init", "manning",
                "frame_every", "out") || error("unknown key $key")
    end
    for key in ("nx", "ny", "dx", "dem", "sea", "t0", "t1", "level", "out")
        haskey(cfg, key) || error("incomplete config: no $key")
    end
    simulate(cfg)
end

if abspath(PROGRAM_FILE) == @__FILE__
    main(ARGS)
end
