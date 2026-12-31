(() => {
    const body = document.body;
    if (!body?.classList.contains('usersite')) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (reducedMotion.matches || typeof HTMLCanvasElement === 'undefined') return;

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return;

    canvas.className = 'christmas-effects-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    body.appendChild(canvas);

    const snowflakes = [];
    const cursorSnow = [];
    const maximumSnowflakes = 150;
    const maximumCursorSnow = 42;
    const pointerFine = window.matchMedia('(pointer: fine)');
    let width = 0;
    let height = 0;
    let lastFrame = 0;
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

    const createSnowflake = (randomizeHeight = false) => ({
        x: Math.random() * width,
        y: randomizeHeight ? Math.random() * height : -4,
        radius: 0.7 + Math.random() * 2.1,
        speed: 20 + Math.random() * 48,
        drift: 7 + Math.random() * 20,
        phase: Math.random() * Math.PI * 2,
        opacity: 0.34 + Math.random() * 0.48
    });

    const seedSnowfall = () => {
        snowflakes.length = 0;
        const count = Math.min(maximumSnowflakes, Math.max(48, Math.floor(width * height / 14500)));
        for (let index = 0; index < count; index += 1) {
            snowflakes.push(createSnowflake(true));
        }
    };

    const drawSnowfall = (delta, now) => {
        for (let index = 0; index < snowflakes.length; index += 1) {
            const flake = snowflakes[index];
            flake.y += flake.speed * delta;
            flake.x += Math.sin(now * 0.00045 + flake.phase) * flake.drift * delta;
            if (flake.y > height + flake.radius) {
                snowflakes[index] = createSnowflake();
                continue;
            }
            if (flake.x < -4) flake.x = width + 3;
            else if (flake.x > width + 4) flake.x = -3;

            context.globalAlpha = flake.opacity;
            context.fillStyle = '#f2f8ff';
            context.shadowColor = '#d9edff';
            context.shadowBlur = flake.radius > 1.8 ? 7 : 3;
            context.beginPath();
            context.arc(flake.x, flake.y, flake.radius, 0, Math.PI * 2);
            context.fill();
        }
        context.globalAlpha = 1;
        context.shadowBlur = 0;
    };

    const drawCursorSnow = delta => {
        for (let index = cursorSnow.length - 1; index >= 0; index -= 1) {
            const flake = cursorSnow[index];
            flake.life -= delta;
            if (flake.life <= 0) {
                cursorSnow.splice(index, 1);
                continue;
            }
            flake.x += flake.vx * delta;
            flake.y += flake.vy * delta;

            const opacity = flake.life / flake.maxLife;
            context.globalAlpha = opacity * 0.82;
            context.strokeStyle = '#e9f5ff';
            context.lineWidth = 0.8;
            context.shadowColor = '#b9ddff';
            context.shadowBlur = 6;
            context.beginPath();
            for (let ray = 0; ray < 3; ray += 1) {
                const angle = (Math.PI * ray) / 3;
                const dx = Math.cos(angle) * flake.radius;
                const dy = Math.sin(angle) * flake.radius;
                context.moveTo(flake.x - dx, flake.y - dy);
                context.lineTo(flake.x + dx, flake.y + dy);
            }
            context.stroke();
        }
        context.globalAlpha = 1;
        context.shadowBlur = 0;
    };

    const render = now => {
        if (!active) return;
        if (!body.classList.contains('christmas-theme')) {
            stop();
            return;
        }

        const delta = Math.min((now - (lastFrame || now)) / 1000, 0.05);
        lastFrame = now;
        context.clearRect(0, 0, width, height);
        drawSnowfall(delta, now);
        if (pointerFine.matches) drawCursorSnow(delta);
        frameId = window.requestAnimationFrame(render);
    };

    const start = () => {
        if (active || reducedMotion.matches || document.hidden) return;
        seedSnowfall();
        active = true;
        lastFrame = 0;
        frameId = window.requestAnimationFrame(render);
    };

    function stop() {
        active = false;
        if (frameId) window.cancelAnimationFrame(frameId);
        frameId = undefined;
        snowflakes.length = 0;
        cursorSnow.length = 0;
        lastPointer = null;
        context.clearRect(0, 0, width, height);
    }

    const syncTheme = () => {
        if (body.classList.contains('christmas-theme')) start();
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
        if (!active || event.pointerType !== 'mouse' || !pointerFine.matches || !body.classList.contains('christmas-theme')) return;
        if (lastPointer) {
            const dx = event.clientX - lastPointer.x;
            const dy = event.clientY - lastPointer.y;
            const distance = Math.hypot(dx, dy);
            const steps = Math.min(7, Math.max(1, Math.ceil(distance / 12)));
            for (let index = 0; index < steps && cursorSnow.length < maximumCursorSnow; index += 1) {
                const progress = (index + 1) / steps;
                cursorSnow.push({
                    x: lastPointer.x + dx * progress,
                    y: lastPointer.y + dy * progress,
                    vx: -dx * 0.018,
                    vy: 12 + Math.random() * 10,
                    radius: 2 + Math.random() * 2.2,
                    life: 0.62,
                    maxLife: 0.62
                });
            }
        }
        lastPointer = { x: event.clientX, y: event.clientY };
    }, { passive: true });

    resize();
    syncTheme();
})();