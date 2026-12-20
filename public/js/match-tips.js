/**
 * Match tips popover interactions & User Profile / Activity Modals
 */

window.toggleTipsPopover = function(event, matchId, side) {
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }
    const popoverId = 'tips-popover-' + matchId + '-' + side;
    const popover = document.getElementById(popoverId);
    if (!popover) return;
    const wasHidden = popover.hidden;
    document.querySelectorAll('.tips-popover:not([hidden])').forEach(p => {
        p.hidden = true;
    });
    popover.hidden = !wasHidden;
};

window.closeTipsPopover = function(matchId, side) {
    const popoverId = 'tips-popover-' + matchId + '-' + side;
    const popover = document.getElementById(popoverId);
    if (popover) {
        popover.hidden = true;
    }
};

document.addEventListener('click', (e) => {
    if (!e.target.closest('.match-tips-panel')) {
        document.querySelectorAll('.tips-popover:not([hidden])').forEach(p => {
            p.hidden = true;
        });
    }
});

/* =========================================================
   GLOBAL MODALS: USER PROFILE (H2H DUEL) & RECENT ACTIVITY
   ========================================================= */

function getOrCreateModalContainer() {
    let container = document.getElementById('app-global-modal');
    if (!container) {
        container = document.createElement('div');
        container.id = 'app-global-modal';
        container.className = 'app-modal-overlay';
        container.hidden = true;
        container.onclick = (e) => {
            if (e.target === container) window.closeAppModal();
        };
        document.body.appendChild(container);
    }
    return container;
}

window.closeAppModal = function() {
    const container = document.getElementById('app-global-modal');
    if (container) {
        container.hidden = true;
        container.innerHTML = '';
    }
    document.body.classList.remove('modal-open');
};

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        document.querySelectorAll('.tips-popover:not([hidden])').forEach(p => {
            p.hidden = true;
        });
        window.closeAppModal();
    }
});

function escapeHtmlClient(str) {
    if (!str) return '';
    return String(str).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

function getMatchDecisionLabel(result, swapShootoutSides = false) {
    if (result?.decidedIn === 'OT') return 'OT';
    if (result?.decidedIn === 'SO') {
        const scoreHomeValue = swapShootoutSides ? result.shootoutScoreAway : result.shootoutScoreHome;
        const scoreAwayValue = swapShootoutSides ? result.shootoutScoreHome : result.shootoutScoreAway;
        const scoreHome = scoreHomeValue === '' || scoreHomeValue == null ? null : Number(scoreHomeValue);
        const scoreAway = scoreAwayValue === '' || scoreAwayValue == null ? null : Number(scoreAwayValue);
        return Number.isInteger(scoreHome) && scoreHome >= 0 && Number.isInteger(scoreAway) && scoreAway >= 0
            ? `SN (${scoreHome}:${scoreAway})`
            : 'SN';
    }
    if (result?.ot === true) return 'OT/SN';
    return result?.overtimeSplitUnavailable === true ? '?' : '';
}

function safeLogoUrl(url) {
    if (!url) return '';
    const str = String(url).trim();
    if (str.startsWith('/') || str.startsWith('https://') || str.startsWith('http://')) {
        return escapeHtmlClient(str);
    }
    return '';
}

window.openUserProfileModal = function(targetUsername) {
    if (!targetUsername) return;
    const container = getOrCreateModalContainer();
    container.hidden = false;
    document.body.classList.add('modal-open');

    // Loading skeleton
    container.innerHTML = `
        <div class="app-modal-card" onclick="event.stopPropagation()">
            <button type="button" class="app-modal-close" onclick="window.closeAppModal()">&times;</button>
            <div style="text-align: center; padding: 40px 20px; color: var(--text-muted, #94a3b8);">
                <div style="display: inline-block; width: 32px; height: 32px; border: 3px solid rgba(255,85,0,0.3); border-top-color: var(--primary, #ff5500); border-radius: 50%; animation: spin 0.8s linear infinite; margin-bottom: 12px;"></div>
                <div style="font-weight: 600;">Načítám profil hráče ${escapeHtmlClient(targetUsername)}...</div>
            </div>
        </div>
    `;

    const urlParams = new URLSearchParams(window.location.search);
    const liga = urlParams.get('liga') || '';
    const season = urlParams.get('season') || '';

    fetch(`/api/user-profile-h2h?targetUser=${encodeURIComponent(targetUsername)}&liga=${encodeURIComponent(liga)}&season=${encodeURIComponent(season)}`)
        .then(res => {
            if (!res.ok) throw new Error('Nepodařilo se načíst profil hráče.');
            return res.json();
        })
        .then(data => {
            const { targetUser, isSelf, h2h, topTeams, recentResults } = data;
            const initial = escapeHtmlClient((targetUser.username || '?')[0].toUpperCase());

            let h2hHtml = '';
            if (!isSelf && h2h) {
                const isMeLeading = h2h.myWins > h2h.targetWins;
                const isTargetLeading = h2h.targetWins > h2h.myWins;

                let duelsListHtml;
                if (h2h.recentDuels && h2h.recentDuels.length > 0) {
                    duelsListHtml = `
                        <div class="modal-section-title">⚔️ Poslední přímé souboje (odlišné tipy)</div>
                        <div class="recent-duels-list">
                            ${h2h.recentDuels.map(d => {
                        const iWon = d.myPts > d.targetPts;
                        const heWon = d.targetPts > d.myPts;
                        return `
                                <div class="recent-duel-item">
                                    <div class="recent-duel-match">
                                        <span class="recent-duel-teams">${escapeHtmlClient(d.homeName)} vs ${escapeHtmlClient(d.awayName)}</span>
                                        <span class="recent-duel-score">${escapeHtmlClient(d.score)}</span>
                                    </div>
                                    <div class="recent-duel-picks">
                                        <span class="pick-badge ${iWon ? 'win' : (heWon ? 'loss' : '')}" title="Tvůj tip">Ty: ${escapeHtmlClient(d.myPick)} (${Number(d.myPts) || 0}b)</span>
                                        <span class="pick-badge ${heWon ? 'win' : (iWon ? 'loss' : '')}" title="Tip soupeře">${escapeHtmlClient(targetUser.username)}: ${escapeHtmlClient(d.targetPick)} (${Number(d.targetPts) || 0}b)</span>
                                    </div>
                                </div>`;
                    }).join('')}
                        </div>
                    `;
                } else {
                    duelsListHtml = `
                        <div style="font-size: 12px; color: var(--text-dim, #64748b); text-align: center; padding: 8px 0; margin-bottom: 14px;">
                            Zatím žádné vyhodnocené zápasy, kde byste tipovali odlišně.
                        </div>
                    `;
                }

                h2hHtml = `
                    <div class="h2h-duel-card">
                        <div class="h2h-duel-header">
                            <span>Vzájemná bilance</span>
                            <span>${(Number(h2h.agreedCount) || 0) + (Number(h2h.disagreedCount) || 0)} společných tipů</span>
                        </div>
                        <div class="h2h-scoreboard">
                            <div class="h2h-player ${isMeLeading ? 'winner' : ''}">
                                <span class="h2h-player-label">Ty</span>
                                <span class="h2h-player-score">${Number(h2h.myWins) || 0}</span>
                            </div>
                            <div class="h2h-vs-center">
                                <span class="h2h-vs-badge">VS</span>
                                <span class="h2h-draws-label">${Number(h2h.draws) || 0} remíz</span>
                            </div>
                            <div class="h2h-player ${isTargetLeading ? 'winner' : ''}">
                                <span class="h2h-player-label">${escapeHtmlClient(targetUser.username)}</span>
                                <span class="h2h-player-score">${Number(h2h.targetWins) || 0}</span>
                            </div>
                        </div>
                        <div class="h2h-agreement-bar">
                            <div class="h2h-agreement-fill" style="width: ${Math.min(100, Math.max(0, Number(h2h.agreementPct) || 0))}%;"></div>
                        </div>
                        <div class="h2h-agreement-text">
                            <span>Míra shody: <strong>${Number(h2h.agreementPct) || 0}%</strong></span>
                            <span>${Number(h2h.agreedCount) || 0} shodných tipů</span>
                        </div>
                    </div>
                    ${duelsListHtml}
                `;
            } else if (isSelf) {
                h2hHtml = `
                    <div style="background: rgba(255, 85, 0, 0.08); border: 1px solid rgba(255, 85, 0, 0.25); border-radius: var(--radius-md, 8px); padding: 14px; margin-bottom: 20px; text-align: center;">
                        <span style="font-weight: 700; color: #fff; font-size: 13px;">Toto je tvůj profil!</span>
                        <p style="margin: 4px 0 0; font-size: 12px; color: var(--text-muted, #94a3b8);">Chceš-li vidět vzájemný H2H duel, klikni v žebříčku nebo u zápasů na jméno kteréhokoliv soupeře.</p>
                    </div>
                `;
            }

            let topTeamsHtml = '';
            if (topTeams && topTeams.length > 0) {
                topTeamsHtml = `
                    <div class="modal-section-title">🏆 Nejúspěšnější týmy v tipech</div>
                    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin-bottom: 10px;">
                        ${topTeams.map(t => `
                            <div style="background: rgba(255, 255, 255, 0.03); border: 1px solid rgba(255, 255, 255, 0.08); border-radius: var(--radius-sm, 6px); padding: 10px; display: flex; align-items: center; gap: 10px;">
                                <img src="${safeLogoUrl(t.logo)}" alt="" style="width: 26px; height: 26px; object-fit: contain;">
                                <div style="flex: 1; min-width: 0;">
                                    <div style="font-weight: 700; color: #fff; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtmlClient(t.name)}</div>
                                    <div style="font-size: 11px; color: var(--accent-green, #22c55e); font-weight: 600;">${Number(t.pct) || 0}% (${Number(t.correct) || 0}/${Number(t.total) || 0})</div>
                                </div>
                            </div>
                        `).join('')}
                    </div>
                `;
            }

            let recentResultsHtml = '';
            if (recentResults && recentResults.length > 0) {
                recentResultsHtml = `
                    <div class="modal-section-title">📋 Nedávné výsledky</div>
                    <div class="activity-matches-list" style="margin-bottom: 16px;">
                        ${recentResults.map(m => `
                            <div class="activity-match-card">
                                <div class="activity-match-top">
                                    <div class="activity-teams">
                                        <img src="${safeLogoUrl(m.homeLogo)}" alt="">
                                        <span>${escapeHtmlClient(m.homeName)}</span>
                                        <span style="color: var(--text-dim); margin: 0 2px;">vs</span>
                                        <span>${escapeHtmlClient(m.awayName)}</span>
                                        <img src="${safeLogoUrl(m.awayLogo)}" alt="">
                                    </div>
                                    <span class="activity-score-badge">${escapeHtmlClient(m.score)}</span>
                                </div>
                                <div class="activity-match-bottom">
                                    <span class="activity-tip-badge ${m.isCorrect ? 'correct' : 'wrong'}">${m.isCorrect ? '✓' : '✗'} Tip: ${escapeHtmlClient(m.userPicked || '?')} (${m.points > 0 ? '+' + Number(m.points) + 'b' : '0b'})</span>
                                </div>
                            </div>
                        `).join('')}
                    </div>
                `;
            }

            container.innerHTML = `
                <div class="app-modal-card" onclick="event.stopPropagation()">
                    <button type="button" class="app-modal-close" onclick="window.closeAppModal()">&times;</button>
                    
                    <div class="modal-user-header">
                        <div class="modal-user-avatar">${initial}</div>
                        <div class="modal-user-info">
                            <h3 class="modal-user-name">
                                ${escapeHtmlClient(targetUser.username)}
                                ${isSelf ? '<span class="modal-rank-badge" style="color: var(--primary, #ff5500); border-color: rgba(255,85,0,0.4); font-size: 10px;">Ty</span>' : ''}
                            </h3>
                            <div class="modal-user-stats-strip">
                                <span class="modal-rank-badge">#${Number(targetUser.rank) || 0} v lize</span>
                                <span><strong>${Number(targetUser.points) || 0}</strong> bodů</span>
                                <span><strong>${Number(targetUser.pct) || 0}%</strong> úspěšnost</span>
                                <span>(${Number(targetUser.correct) || 0} z ${Number(targetUser.totalTipped) || 0})</span>
                            </div>
                        </div>
                    </div>

                    ${h2hHtml}
                    ${topTeamsHtml}
                    ${recentResultsHtml}
                </div>
            `;
        })
        .catch(err => {
            container.innerHTML = `
                <div class="app-modal-card" onclick="event.stopPropagation()">
                    <button type="button" class="app-modal-close" onclick="window.closeAppModal()">&times;</button>
                    <div style="text-align: center; padding: 30px; color: #f87171;">
                        <p style="font-weight: 700; margin: 0 0 8px 0;">Chyba načtení</p>
                        <p style="font-size: 12px; color: var(--text-muted); margin: 0;">${escapeHtmlClient(err.message)}</p>
                    </div>
                </div>
            `;
        });
};

window.openRecentActivityModal = function() {
    const container = getOrCreateModalContainer();
    container.hidden = false;
    document.body.classList.add('modal-open');

    // Loading skeleton
    container.innerHTML = `
        <div class="app-modal-card" onclick="event.stopPropagation()">
            <button type="button" class="app-modal-close" onclick="window.closeAppModal()">&times;</button>
            <div style="text-align: center; padding: 40px 20px; color: var(--text-muted, #94a3b8);">
                <div style="display: inline-block; width: 32px; height: 32px; border: 3px solid rgba(255,85,0,0.3); border-top-color: var(--primary, #ff5500); border-radius: 50%; animation: spin 0.8s linear infinite; margin-bottom: 12px;"></div>
                <div style="font-weight: 600;">Načítám tvé nedávné výsledky...</div>
            </div>
        </div>
    `;

    const urlParams = new URLSearchParams(window.location.search);
    const liga = urlParams.get('liga') || '';
    const season = urlParams.get('season') || '';

    fetch(`/api/recent-activity?liga=${encodeURIComponent(liga)}&season=${encodeURIComponent(season)}`)
        .then(res => {
            if (!res.ok) throw new Error('Nepodařilo se načíst nedávné výsledky.');
            return res.json();
        })
        .then(data => {
            const { results, totalEarned, totalPossible } = data;
            const safeTotalEarned = Number(totalEarned) || 0;
            const safeTotalPossible = Number(totalPossible) || 0;
            const pct = safeTotalPossible > 0 ? Math.round((safeTotalEarned / safeTotalPossible) * 100) : 0;

            const card = document.createElement('div');
            card.className = 'app-modal-card';
            card.onclick = (e) => e.stopPropagation();

            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'app-modal-close';
            closeBtn.innerHTML = '&times;';
            closeBtn.onclick = () => window.closeAppModal();
            card.appendChild(closeBtn);

            const header = document.createElement('div');
            header.style.marginBottom = '16px';
            header.innerHTML = `
                <h3 style="margin: 0 0 4px 0; font-size: 18px; font-weight: 800; color: #fff; display: flex; align-items: center; gap: 8px;">
                    ⚡ Nedávné výsledky & Tvoje body
                </h3>
                <p style="margin: 0; font-size: 12px; color: var(--text-muted, #94a3b8);">Rychlý přehled tvých trefených tipů z posledních odehraných zápasů</p>
            `;
            card.appendChild(header);

            const banner = document.createElement('div');
            banner.className = 'activity-banner';
            banner.innerHTML = `
                <div class="activity-banner-stats">
                    <span class="activity-banner-title">Bilance z posledních ${safeTotalPossible} zápasů</span>
                    <span class="activity-banner-score">+${safeTotalEarned} bodů</span>
                </div>
                <div style="text-align: right;">
                    <span style="font-size: 20px; font-weight: 800; color: ${pct >= 50 ? 'var(--accent-green, #22c55e)' : '#f87171'}; font-family: 'JetBrains Mono', monospace;">${pct}%</span>
                    <div style="font-size: 10px; color: var(--text-dim, #64748b);">úspěšnost</div>
                </div>
            `;
            card.appendChild(banner);

            const sectionTitle = document.createElement('div');
            sectionTitle.className = 'modal-section-title';
            sectionTitle.textContent = 'Poslední odehrané zápasy';
            card.appendChild(sectionTitle);

            const listContainer = document.createElement('div');
            listContainer.className = 'activity-matches-list';

            if (Array.isArray(results) && results.length > 0) {
                results.forEach(m => {
                    const matchCard = document.createElement('div');
                    matchCard.className = 'activity-match-card';

                    const topRow = document.createElement('div');
                    topRow.className = 'activity-match-top';

                    const teamsDiv = document.createElement('div');
                    teamsDiv.className = 'activity-teams';

                    const homeImg = document.createElement('img');
                    homeImg.src = safeLogoUrl(m.homeLogo);
                    homeImg.alt = '';

                    const homeSpan = document.createElement('span');
                    homeSpan.textContent = m.homeName || '';

                    const vsSpan = document.createElement('span');
                    vsSpan.style.cssText = 'color: var(--text-dim); margin: 0 2px;';
                    vsSpan.textContent = 'vs';

                    const awaySpan = document.createElement('span');
                    awaySpan.textContent = m.awayName || '';

                    const awayImg = document.createElement('img');
                    awayImg.src = safeLogoUrl(m.awayLogo);
                    awayImg.alt = '';

                    teamsDiv.append(homeImg, homeSpan, vsSpan, awaySpan, awayImg);

                    const scoreBadge = document.createElement('span');
                    scoreBadge.className = 'activity-score-badge';
                    scoreBadge.textContent = m.score || '';
                    const decisionLabel = getMatchDecisionLabel(m);
                    if (decisionLabel) {
                        const decisionSmall = document.createElement('small');
                        decisionSmall.style.cssText = 'font-size:10px; color:var(--accent-amber);';
                        decisionSmall.textContent = decisionLabel;
                        scoreBadge.appendChild(decisionSmall);
                    }

                    topRow.append(teamsDiv, scoreBadge);

                    const bottomRow = document.createElement('div');
                    bottomRow.className = 'activity-match-bottom';

                    const tipBadge = document.createElement('span');
                    if (m.isFriendly) {
                        tipBadge.className = 'activity-tip-badge';
                        tipBadge.textContent = `${Number(m.points) || 0} b.`;
                    } else if (!m.userPicked) {
                        tipBadge.className = 'activity-tip-badge untipped';
                        tipBadge.textContent = 'Netipováno (0b)';
                    } else if (m.isCorrect) {
                        tipBadge.className = 'activity-tip-badge correct';
                        tipBadge.textContent = `✓ Tip: ${m.userPicked} (+${Number(m.points) || 0}b)`;
                    } else {
                        tipBadge.className = 'activity-tip-badge wrong';
                        tipBadge.textContent = `✗ Tip: ${m.userPicked} (0b)`;
                    }

                    const communityHome = Number(m.community?.home) || 0;
                    const communityAway = Number(m.community?.away) || 0;
                    const totalCommunity = communityHome + communityAway;
                    const correctCount = m.winner === 'home' ? communityHome : (m.winner === 'away' ? communityAway : 0);
                    const communityPct = totalCommunity > 0 ? Math.round((correctCount / totalCommunity) * 100) : 0;

                    const communitySpan = document.createElement('span');
                    communitySpan.className = 'activity-community-stats';
                    communitySpan.textContent = `Trefilo ${correctCount} z ${totalCommunity} tipérů (${communityPct}%)`;

                    bottomRow.append(tipBadge);
                    if (!m.isFriendly) bottomRow.appendChild(communitySpan);
                    matchCard.append(topRow, bottomRow);
                    listContainer.appendChild(matchCard);
                });
            } else {
                const emptyDiv = document.createElement('div');
                emptyDiv.style.cssText = 'text-align: center; padding: 30px 10px; color: var(--text-dim, #64748b);';
                emptyDiv.textContent = 'Zatím zde nejsou žádné vyhodnocené zápasy.';
                listContainer.appendChild(emptyDiv);
            }

            card.appendChild(listContainer);
            container.replaceChildren(card);
        })
        .catch(err => {
            container.innerHTML = `
                <div class="app-modal-card" onclick="event.stopPropagation()">
                    <button type="button" class="app-modal-close" onclick="window.closeAppModal()">&times;</button>
                    <div style="text-align: center; padding: 30px; color: #f87171;">
                        <p style="font-weight: 700; margin: 0 0 8px 0;">Chyba načtení</p>
                        <p style="font-size: 12px; color: var(--text-muted); margin: 0;">${escapeHtmlClient(err.message)}</p>
                    </div>
                </div>
            `;
        });
};

/* =========================================================
   MATCH DETAIL MODAL
   ========================================================= */

window.openMatchDetailModal = function(matchId, opts) {
    if (!matchId) return;
    const container = getOrCreateModalContainer();
    container.hidden = false;
    document.body.classList.add('modal-open');

    container.innerHTML = `
        <div class="app-modal-card" onclick="event.stopPropagation()">
            <button type="button" class="app-modal-close" onclick="window.closeAppModal()">&times;</button>
            <div style="text-align: center; padding: 40px 20px; color: var(--text-muted, #94a3b8);">
                <div style="display: inline-block; width: 32px; height: 32px; border: 3px solid rgba(255,85,0,0.3); border-top-color: var(--primary, #ff5500); border-radius: 50%; animation: spin 0.8s linear infinite; margin-bottom: 12px;"></div>
                <div style="font-weight: 600;">Načítám detail zápasu...</div>
            </div>
        </div>
    `;

    const urlParams = new URLSearchParams(window.location.search);
    const liga = (opts && opts.liga) || urlParams.get('liga') || '';
    const season = (opts && opts.season) || urlParams.get('season') || '';

    fetch(`/api/match-detail?matchId=${encodeURIComponent(matchId)}&liga=${encodeURIComponent(liga)}&season=${encodeURIComponent(season)}`)
        .then(res => {
            if (!res.ok) throw new Error('Nepodařilo se načíst detail zápasu.');
            return res.json();
        })
        .then(data => {
            const { match, myTip, isStarted, h2h, h2hOther } = data;
            const m = match;

            const badges = [];
            if (m.season) badges.push(`Sezóna ${m.season}`);
            if (m.liga) badges.push(m.liga);
            if (m.isFriendly) badges.push('Přátelský zápas · mimo ligovou tabulku');
            else if (m.isPlayoff) badges.push(`Playoff · BO${Number(m.bo) || 1}`);
            else badges.push('Základní část');
            if (m.postponed) badges.push('Odloženo');
            if (m.locked) badges.push('Uzavřeno');
            if (m.result) badges.push('Výsledek');

            const dateStr = m.datetime ? escapeHtmlClient(String(m.datetime).replace('T', ' ')) : '';

            let resultHtml = '';
            if (m.result) {
                const decisionLabel = getMatchDecisionLabel(m.result);
                resultHtml = `
                    <div style="text-align: center; margin: 10px 0 14px;">
                        <span style="font-size: 26px; font-weight: 800; color: #fff; font-family: 'JetBrains Mono', monospace;">${Number(m.result.scoreHome) || 0}:${Number(m.result.scoreAway) || 0}${decisionLabel ? `<small style="font-size:14px; color:var(--accent-amber);">${decisionLabel}</small>` : ''}</span>
                    </div>`;
            }

            let myTipHtml = '';
            if (myTip && myTip.winner) {
                const pickedName = myTip.winner === 'home' ? m.homeName : m.awayName;
                myTipHtml = `<div style="text-align: center; margin-bottom: 14px; font-size: 13px; color: var(--text-muted);">Tvůj tip: <strong style="color: #fff;">${escapeHtmlClient(pickedName)}</strong>${myTip.extraDetail ? ` (${escapeHtmlClient(myTip.extraDetail)})` : ''}</div>`;
            } else if (!isStarted) {
                myTipHtml = `<div style="text-align: center; margin-bottom: 14px; font-size: 12px; color: var(--accent-amber);">Na tento zápas jsi ještě netipoval</div>`;
            }

            let seriesHtml = '';
            if (m.isPlayoff && m.playedMatches && m.playedMatches.length > 0) {
                seriesHtml = `
                    <div class="modal-section-title">Průběh série</div>
                    <div style="margin-bottom: 14px;">
                        ${m.playedMatches.map((pm, idx) => {
                    const displayHome = pm.sideSwap ? m.awayName : m.homeName;
                    const displayAway = pm.sideSwap ? m.homeName : m.awayName;
                    const displayScoreH = Number(pm.sideSwap ? pm.scoreAway : pm.scoreHome) || 0;
                    const displayScoreA = Number(pm.sideSwap ? pm.scoreHome : pm.scoreAway) || 0;
                    const actualHomeWon = pm.scoreHome > pm.scoreAway || (pm.scoreHome === pm.scoreAway && pm.shootoutScoreHome > pm.shootoutScoreAway);
                    const actualAwayWon = pm.scoreAway > pm.scoreHome || (pm.scoreHome === pm.scoreAway && pm.shootoutScoreAway > pm.shootoutScoreHome);
                    const homeWon = (actualHomeWon && !pm.sideSwap) || (actualAwayWon && pm.sideSwap);
                    const awayWon = (actualAwayWon && !pm.sideSwap) || (actualHomeWon && pm.sideSwap);
                    return `
                            <div style="display: flex; justify-content: space-between; align-items: center; padding: 6px 10px; background: rgba(255,255,255,0.03); border-radius: 6px; margin-bottom: 4px; font-size: 12px;">
                                <span style="color: var(--text-dim);">${idx + 1}.</span>
                                <span style="flex: 1; text-align: center; color: ${homeWon ? '#fff' : 'var(--text-dim)'}; font-weight: ${homeWon ? '700' : '400'};">${escapeHtmlClient(displayHome)}</span>
                                <span style="font-family: 'JetBrains Mono', monospace; font-weight: 700; color: #fff; margin: 0 10px;">${displayScoreH}:${displayScoreA}${getMatchDecisionLabel(pm, pm.sideSwap) ? ` ${getMatchDecisionLabel(pm, pm.sideSwap)}` : ''}</span>
                                <span style="flex: 1; text-align: center; color: ${awayWon ? '#fff' : 'var(--text-dim)'}; font-weight: ${awayWon ? '700' : '400'};">${escapeHtmlClient(displayAway)}</span>
                            </div>`;
                }).join('')}
                    </div>`;
            }

            const renderH2hBlock = (h2hData, title) => {
                if (!h2hData || !h2hData.matches || h2hData.matches.length === 0) return '';
                const st = h2hData.stats || {};
                return `
                    <div class="modal-section-title">${escapeHtmlClient(title)}</div>
                    <div style="display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; margin-bottom: 12px;">
                        <span style="background: rgba(255,255,255,0.06); border-radius: 8px; padding: 4px 10px; font-size: 11px; color: var(--text-muted);">Celkem: <strong style="color:#fff;">${Number(st.total) || 0}</strong></span>
                        <span style="background: rgba(255,255,255,0.06); border-radius: 8px; padding: 4px 10px; font-size: 11px; color: var(--text-muted);">${escapeHtmlClient(m.homeName)}: <strong style="color:#fff;">${Number(st.homeWins) || 0}</strong> výher</span>
                        <span style="background: rgba(255,255,255,0.06); border-radius: 8px; padding: 4px 10px; font-size: 11px; color: var(--text-muted);">${escapeHtmlClient(m.awayName)}: <strong style="color:#fff;">${Number(st.awayWins) || 0}</strong> výher</span>
                        ${st.draws ? `<span style="background: rgba(255,255,255,0.06); border-radius: 8px; padding: 4px 10px; font-size: 11px; color: var(--text-muted);">Remízy: <strong style="color:#fff;">${Number(st.draws) || 0}</strong></span>` : ''}
                        <span style="background: rgba(255,255,255,0.06); border-radius: 8px; padding: 4px 10px; font-size: 11px; color: var(--text-muted);">Ø gólů: <strong style="color:#fff;">${escapeHtmlClient(st.avgGoals || '0.00')}</strong></span>
                    </div>
                    <div style="margin-bottom: 10px;">
                        ${h2hData.matches.map(h => {
                    const homeWon = h.homeWon === true;
                    const awayWon = h.awayWon === true;
                    const hasSeries = h.isPlayoff && h.playedMatches && h.playedMatches.length > 0;
                    const safeSeriesId = escapeHtmlClient('h2h-series-' + String(h.id || '').replace(/[^a-zA-Z0-9_-]/g, ''));
                    let seriesRows = '';
                    if (hasSeries) {
                        seriesRows = h.playedMatches.map((pm, idx) => {
                            const dHome = pm.sideSwap ? h.awayName : h.homeName;
                            const dAway = pm.sideSwap ? h.homeName : h.awayName;
                            const dSH = Number(pm.sideSwap ? pm.scoreAway : pm.scoreHome) || 0;
                            const dSA = Number(pm.sideSwap ? pm.scoreHome : pm.scoreAway) || 0;
                            const actualHomeWon = pm.scoreHome > pm.scoreAway || (pm.scoreHome === pm.scoreAway && pm.shootoutScoreHome > pm.shootoutScoreAway);
                            const actualAwayWon = pm.scoreAway > pm.scoreHome || (pm.scoreHome === pm.scoreAway && pm.shootoutScoreAway > pm.shootoutScoreHome);
                            const gHomeWon = (actualHomeWon && !pm.sideSwap) || (actualAwayWon && pm.sideSwap);
                            const gAwayWon = (actualAwayWon && !pm.sideSwap) || (actualHomeWon && pm.sideSwap);
                            return `
                                    <div style="display: flex; align-items: center; gap: 6px; padding: 3px 6px; font-size: 11px;">
                                        <span style="color: var(--text-dim); width: 14px; flex-shrink: 0;">${idx + 1}.</span>
                                        <span style="flex: 1; text-align: right; ${gHomeWon ? 'color: #fff; font-weight: 700;' : 'color: var(--text-dim);'}">${escapeHtmlClient(dHome)}</span>
                                        <span style="font-family: 'JetBrains Mono', monospace; font-weight: 700; color: #fff; margin: 0 4px;">${dSH}:${dSA}${getMatchDecisionLabel(pm, pm.sideSwap) ? ` ${getMatchDecisionLabel(pm, pm.sideSwap)}` : ''}</span>
                                        <span style="flex: 1; ${gAwayWon ? 'color: #fff; font-weight: 700;' : 'color: var(--text-dim);'}">${escapeHtmlClient(dAway)}</span>
                                    </div>`;
                        }).join('');
                    }
                    return `
                            <div>
                                <div style="display: flex; align-items: center; gap: 8px; padding: 6px 10px; background: rgba(255,255,255,0.03); border-radius: 6px; margin-bottom: 4px; font-size: 12px;">
                                    <span style="color: var(--text-dim); min-width: 85px; font-size: 10px;">${h.date ? escapeHtmlClient(String(h.date).replace('T', ' ')) : ''}<br><span style="font-size: 9px; opacity: 0.8;">${escapeHtmlClient(h.season || '')}${h.liga ? ' · ' + escapeHtmlClient(h.liga) : ''}${h.isFriendly ? ' · Přátelský' : h.isPlayoff ? ' · Playoff BO' + (Number(h.bo) || 1) : ' · Zákl.'}</span></span>
                                    <img src="${safeLogoUrl(h.homeLogo)}" alt="" style="width: 18px; height: 18px; object-fit: contain;">
                                    <span style="flex: 1; text-align: right; ${homeWon ? 'color: #fff; font-weight: 700;' : 'color: var(--text-dim);'}">${escapeHtmlClient(h.homeName)}</span>
                                    <span style="font-family: 'JetBrains Mono', monospace; font-weight: 700; color: #fff; margin: 0 6px;">${escapeHtmlClient(h.score)}</span>
                                    <span style="flex: 1; ${awayWon ? 'color: #fff; font-weight: 700;' : 'color: var(--text-dim);'}">${escapeHtmlClient(h.awayName)}</span>
                                    <img src="${safeLogoUrl(h.awayLogo)}" alt="" style="width: 18px; height: 18px; object-fit: contain;">
                                    ${hasSeries ? `<button type="button" class="h2h-series-toggle" onclick="toggleH2hSeries('${safeSeriesId}', this)" style="border: none; background: rgba(255,255,255,0.08); color: var(--text-muted); border-radius: 6px; width: 20px; height: 20px; font-size: 10px; cursor: pointer; flex-shrink: 0;" title="Rozpad série">▸</button>` : ''}
                                </div>
                                ${hasSeries ? `<div id="${safeSeriesId}" style="display: none; padding: 4px 10px 8px 34px; background: rgba(255,255,255,0.02); border-radius: 0 0 6px 6px; margin-bottom: 4px;">${seriesRows}</div>` : ''}
                            </div>`;
                }).join('')}
                    </div>`;
            };

            const h2hHtml = renderH2hBlock(h2h, 'Vzájemná střetnutí (H2H)');
            const h2hOtherHtml = renderH2hBlock(h2hOther, 'Ostatní soutěže');

            container.innerHTML = `
                <div class="app-modal-card" onclick="event.stopPropagation()">
                    <button type="button" class="app-modal-close" onclick="window.closeAppModal()">&times;</button>

                    <div style="text-align: center; margin-bottom: 14px;">
                        <div style="display: flex; align-items: center; justify-content: center; gap: 14px; margin-bottom: 8px;">
                            <img src="${safeLogoUrl(m.homeLogo)}" alt="" style="width: 44px; height: 44px; object-fit: contain;">
                            <span style="font-size: 11px; color: var(--text-dim); font-weight: 600;">VS</span>
                            <img src="${safeLogoUrl(m.awayLogo)}" alt="" style="width: 44px; height: 44px; object-fit: contain;">
                        </div>
                        <h3 style="margin: 0 0 4px 0; font-size: 17px; font-weight: 800; color: #fff;">
                            ${escapeHtmlClient(m.homeName)} <span style="color: var(--text-dim); font-weight: 400; font-size: 13px;">vs</span> ${escapeHtmlClient(m.awayName)}
                        </h3>
                        <div style="font-size: 12px; color: var(--text-muted);">
                            ${dateStr}
                            ${badges.length ? ' · ' + badges.map(b => `<span style="display:inline-block; background: rgba(255,255,255,0.08); border-radius: 10px; padding: 1px 8px; margin-left: 4px; font-size: 10px; font-weight: 700;">${escapeHtmlClient(b)}</span>`).join('') : ''}
                        </div>
                    </div>

                    ${resultHtml}
                    ${myTipHtml}
                    ${seriesHtml}
                    ${h2hHtml}
                    ${h2hOtherHtml}

                    ${opts && opts.showMainLink ? `
                    <div style="text-align: center; margin-top: 16px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,0.08);">
                        <a href="/?liga=${encodeURIComponent(m.liga || '')}&season=${encodeURIComponent(m.season || '')}" style="display: inline-block; padding: 8px 18px; background: var(--primary, #ff5500); color: #fff; border-radius: 8px; font-size: 12px; font-weight: 700; text-decoration: none;">Otevřít na hlavní stránce →</a>
                    </div>` : ''}
                </div>
            `;
        })
        .catch(err => {
            container.innerHTML = `
                <div class="app-modal-card" onclick="event.stopPropagation()">
                    <button type="button" class="app-modal-close" onclick="window.closeAppModal()">&times;</button>
                    <div style="text-align: center; padding: 30px; color: #f87171;">
                        <p style="font-weight: 700; margin: 0 0 8px 0;">Chyba načtení</p>
                        <p style="font-size: 12px; color: var(--text-muted); margin: 0;">${escapeHtmlClient(err.message)}</p>
                    </div>
                </div>
            `;
        });
};

window.toggleH2hSeries = function(seriesId, btn) {
    const el = document.getElementById(seriesId);
    if (!el) return;
    const isHidden = el.style.display === 'none';
    el.style.display = isHidden ? 'block' : 'none';
    if (btn) btn.textContent = isHidden ? '▾' : '▸';
};

/* =========================================================
   DEADLINE COUNTDOWN (vizuální uzávěrka tipování)
   ========================================================= */

function formatDeadlineText(diffMs) {
    const totalSec = Math.max(0, Math.floor(diffMs / 1000));
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${mins}m`;
    if (mins > 0) return `${mins}m`;
    return `${totalSec}s`;
}

function updateMatchDeadlines() {
    const now = Date.now();
    document.querySelectorAll('.match-deadline[data-deadline-epoch]').forEach(el => {
        const epoch = parseInt(el.dataset.deadlineEpoch, 10);
        if (Number.isNaN(epoch)) return;
        const diff = epoch - now;
        if (diff <= 0) {
            el.textContent = 'Uzavřeno';
            el.classList.add('deadline-passed');
            el.classList.remove('deadline-urgent');
            return;
        }
        el.textContent = formatDeadlineText(diff);
        el.classList.toggle('deadline-urgent', diff < 15 * 60 * 1000);
        el.classList.remove('deadline-passed');
    });
}

document.addEventListener('DOMContentLoaded', () => {
    updateMatchDeadlines();
    setInterval(updateMatchDeadlines, 1000);
});