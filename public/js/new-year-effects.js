(() => {
    const body = document.body;
    if (!body?.classList.contains('usersite')) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (reducedMotion.matches || typeof HTMLCanvasElement === 'undefined') return;

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return;

    canvas.className = 'new-year-effects-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    body.appendChild(canvas);

    const fireworks = [];
    const comet = [];
    const colors = ['#f0c96b', '#a88af0', '#f7f3ff', '#f28c7b', '#87d9d0'];
    const maximumParticles = 150;
    const maximumCometParticles = 44;
    const pointerFine = window.matchMedia('(pointer: fine)');
    let width = 0;
    let height = 0;
    let lastFrame = 0;
    let nextBurstAt = 0;
    let lastPointer = null;
    let frameId;
    let active = false;

    const resize = () => {
        width = window.innerWidth;
        height = window.innerHeight;
        const pixelBudgetRatio = Math.sqrt(4_000_000 / Math.max(1, width * height));
        const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5, pixelBudgetRatio);
        canvas.width = Math.round(width * pixelRatio);
        canvas.height = Math.round(height * pixelRatio);
        context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    };

    const createBurst = (now) => {
        const x = width * (0.12 + Math.random() * 0.76);
        const y = height * (0.12 + Math.random() * 0.42);
        const color = colors[Math.floor(Math.random() * colors.length)];
        const count = 24 + Math.floor(Math.random() * 13);
        const speed = 1.15 + Math.random() * 1.35;

        for (let index = 0; index < count && fireworks.length < maximumParticles; index += 1) {
            const angle = (Math.PI * 2 * index) / count + (Math.random() - 0.5) * 0.12;
            const velocity = speed * (0.55 + Math.random() * 0.7);
            fireworks.push({
                x,
                y,
                vx: Math.cos(angle) * velocity,
                vy: Math.sin(angle) * velocity,
                color,
                life: 0.9 + Math.random() * 0.45,
                maxLife: 1.25
            });
        }
        nextBurstAt = now + 1050 + Math.random() * 1250;
    };

    const drawFireworks = (delta) => {
        for (let index = fireworks.length - 1; index >= 0; index -= 1) {
            const particle = fireworks[index];
            particle.life -= delta;
            if (particle.life <= 0) {
                fireworks.splice(index, 1);
                continue;
            }

            particle.x += particle.vx * delta * 60;
            particle.y += particle.vy * delta * 60;
            particle.vy += 0.012 * delta * 60;
            const opacity = Math.min(1, particle.life / particle.maxLife);
            context.globalAlpha = opacity;
            context.fillStyle = particle.color;
            context.shadowColor = particle.color;
            context.shadowBlur = 8;
            context.beginPath();
            context.arc(particle.x, particle.y, 1.15 + opacity * 0.65, 0, Math.PI * 2);
            context.fill();
        }
        context.globalAlpha = 1;
        context.shadowBlur = 0;
    };

    const drawComet = (delta) => {
        for (let index = comet.length - 1; index >= 0; index -= 1) {
            const particle = comet[index];
            particle.life -= delta;
            if (particle.life <= 0) {
                comet.splice(index, 1);
                continue;
            }
            particle.x += particle.vx * delta * 60;
            particle.y += particle.vy * delta * 60;
        }

        if (comet.length < 2) return;
        context.lineCap = 'round';
        for (let index = 1; index < comet.length; index += 1) {
            const previous = comet[index - 1];
            const current = comet[index];
            const opacity = Math.min(previous.life, current.life) / 0.42;
            context.globalAlpha = opacity * 0.72;
            context.strokeStyle = '#f0c96b';
            context.lineWidth = 0.8 + opacity * 2.1;
            context.shadowColor = '#f0c96b';
            context.shadowBlur = 9;
            context.beginPath();
            context.moveTo(previous.x, previous.y);
            context.lineTo(current.x, current.y);
            context.stroke();
        }
        context.globalAlpha = 1;
        context.shadowBlur = 0;
    };

    const render = (now) => {
        if (!active) return;
        if (!body.classList.contains('new-year-theme')) {
            stop();
            return;
        }

        const delta = Math.min((now - (lastFrame || now)) / 1000, 0.04);
        lastFrame = now;
        context.clearRect(0, 0, width, height);
        if (now >= nextBurstAt) createBurst(now);
        drawFireworks(delta);
        if (pointerFine.matches) drawComet(delta);
        frameId = window.requestAnimationFrame(render);
    };

    const start = () => {
        if (active || reducedMotion.matches || document.hidden) return;
        active = true;
        lastFrame = 0;
        nextBurstAt = performance.now() + 180;
        frameId = window.requestAnimationFrame(render);
    };

    function stop() {
        active = false;
        if (frameId) window.cancelAnimationFrame(frameId);
        frameId = undefined;
        fireworks.length = 0;
        comet.length = 0;
        lastPointer = null;
        context.clearRect(0, 0, width, height);
    }

    const syncTheme = () => {
        if (body.classList.contains('new-year-theme')) start();
        else stop();
    };

    const observer = new MutationObserver(syncTheme);
    observer.observe(body, { attributes: true, attributeFilter: ['class'] });

    window.addEventListener('resize', resize, { passive: true });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) stop();
        else syncTheme();
    });
    reducedMotion.addEventListener?.('change', () => {
        if (reducedMotion.matches) stop();
        else syncTheme();
    });

    window.addEventListener('pointermove', event => {
        if (!active || event.pointerType !== 'mouse' || !pointerFine.matches || !body.classList.contains('new-year-theme')) return;
        if (lastPointer) {
            const dx = event.clientX - lastPointer.x;
            const dy = event.clientY - lastPointer.y;
            const distance = Math.hypot(dx, dy);
            const steps = Math.min(8, Math.max(1, Math.ceil(distance / 10)));
            for (let index = 0; index < steps && comet.length < maximumCometParticles; index += 1) {
                const progress = (index + 1) / steps;
                comet.push({
                    x: lastPointer.x + dx * progress,
                    y: lastPointer.y + dy * progress,
                    vx: -dx * 0.012,
                    vy: -dy * 0.012,
                    life: 0.42
                });
            }
        }
        lastPointer = { x: event.clientX, y: event.clientY };
    }, { passive: true });

    resize();
    syncTheme();
})();