(function (global) {
  "use strict";

  const DisneyApp = (global.DisneyApp = global.DisneyApp || {});

  function normalizeName(str) {
    if (!str) return "";
    return String(str)
      .toLowerCase()
      .replace(/[“”"'’`!！?？:：・\-–—()（）]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function formatTime(mins) {
    const clamped = Math.max(0, Math.round(mins));
    const h = Math.floor(clamped / 60);
    const m = clamped % 60;
    return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
  }

  function getCurveMultiplier(curve, timeMin) {
    const h = timeMin / 60;
    if (curve === "morning_spike") {
      if (h < 9.5) return 0.92;
      if (h < 11.5) return 1.24;
      if (h < 14.5) return 1.15;
      if (h < 17.5) return 1.02;
      if (h < 19.5) return 0.88;
      return 0.68;
    }
    if (curve === "steady_high") {
      if (h < 9.5) return 0.72;
      if (h < 12.0) return 1.05;
      if (h < 16.5) return 1.10;
      if (h < 19.0) return 0.96;
      return 0.70;
    }
    if (curve === "afternoon_peak") {
      if (h < 10.0) return 0.62;
      if (h < 12.5) return 0.96;
      if (h < 16.5) return 1.22;
      if (h < 19.0) return 0.95;
      return 0.65;
    }
    // evening_dip
    if (h < 10.0) return 0.58;
    if (h < 13.0) return 0.95;
    if (h < 16.5) return 1.12;
    if (h < 18.5) return 0.85;
    return 0.52;
  }

  function isMajorParadeActive(timeMin, activeParades) {
    if (!activeParades || !activeParades.length) return false;
    for (const p of activeParades) {
      if (p.category === "day_parade" || p.category === "night_parade") {
        if (timeMin >= p.startMin - 5 && timeMin <= p.startMin + p.durationMin - 5) {
          return true;
        }
      }
    }
    return false;
  }

  function matchLiveData(parkId, apiPayload) {
    const park = DisneyApp.PARKS[parkId];
    if (!park || !apiPayload || !Array.isArray(apiPayload.rides)) {
      return {
        liveState: {},
        estimatedCrowdRate: null,
        openCount: 0,
        matchedCount: 0,
        shows: []
      };
    }

    const liveState = {};
    const matchedRideObjects = new Set();
    let weightedRatioSum = 0;
    let weightSum = 0;
    let matchedCount = 0;
    const isParkOpen = Boolean(apiPayload.isParkOpen);

    for (const attr of park.attractions) {
      const keywords = (attr.apiKeywords || []).map(normalizeName);
      let matched = null;

      for (const ride of apiPayload.rides) {
        const rName = normalizeName(ride.name);
        if (!rName) continue;
        const hit = keywords.some((kw) => kw && rName.includes(kw));
        if (hit) {
          matched = ride;
          matchedRideObjects.add(ride);
          break;
        }
      }

      if (matched) {
        matchedCount += 1;
        let status = matched.status || (matched.isOpen ? "OPERATING" : "CLOSED");
        if (!matched.isOpen && isParkOpen && status === "CLOSED") {
          status = "DOWN";
        }
        const waitTime = Math.max(0, Math.round(matched.waitTime || 0));
        liveState[attr.id] = {
          waitTime,
          isOpen: Boolean(matched.isOpen),
          status,
          lastUpdated: matched.lastUpdated || apiPayload.fetchedAt || "",
          delta: 0
        };

        if (matched.isOpen && attr.baseWait > 0) {
          const weight = Math.max(1, attr.popularity);
          const ratio = waitTime / attr.baseWait;
          weightedRatioSum += ratio * weight;
          weightSum += weight;
        }
      }
    }

    let estimatedCrowdRate = null;
    if (weightSum > 0 && isParkOpen) {
      const avgRatio = weightedRatioSum / weightSum;
      estimatedCrowdRate = Math.max(15, Math.min(98, Math.round(50 * Math.pow(avgRatio, 0.85))));
    }

    const extraLiveRides = apiPayload.rides
      .filter((r) => !matchedRideObjects.has(r))
      .map((r) => ({
        name: r.name,
        waitTime: Math.max(0, Math.round(r.waitTime || 0)),
        isOpen: Boolean(r.isOpen),
        status: r.status || (r.isOpen ? "OPERATING" : "CLOSED")
      }));

    return {
      liveState,
      estimatedCrowdRate,
      openCount: apiPayload.openCount || 0,
      matchedCount,
      shows: apiPayload.shows || [],
      extraLiveRides
    };
  }

  function predictWait(attraction, timeMin, crowdRate, liveState, referenceNowMin, activeParades) {
    const safeRate = Math.max(10, Math.min(100, crowdRate));
    const scale = Math.pow(safeRate / 50, 1.2);
    const mult = getCurveMultiplier(attraction.curve, timeMin);
    let modelWait = attraction.baseWait * scale * mult;

    if (isMajorParadeActive(timeMin, activeParades)) {
      modelWait *= 0.82;
    }

    modelWait = Math.max(5, Math.round(modelWait / 5) * 5);

    const live = liveState && liveState[attraction.id];
    if (live) {
      const distFromNow = Math.abs(timeMin - referenceNowMin);
      if (live.status === "DOWN" || (!live.isOpen && distFromNow <= 60)) {
        if (distFromNow <= 60) {
          return { wait: null, status: "DOWN", modelWait, isLiveBlended: true, delta: live.delta || 0 };
        }
      }

      if (live.isOpen) {
        const refMult = getCurveMultiplier(attraction.curve, referenceNowMin);
        const refModel = Math.max(5, attraction.baseWait * scale * refMult);
        const diff = live.waitTime - refModel;
        const blend = Math.exp(-distFromNow / 150);
        const blended = Math.max(5, Math.round((modelWait + diff * blend) / 5) * 5);
        return {
          wait: blended,
          status: "OPERATING",
          modelWait,
          isLiveBlended: distFromNow <= 120,
          delta: live.delta || 0
        };
      }
    }

    return {
      wait: modelWait,
      status: "OPERATING",
      modelWait,
      isLiveBlended: false,
      delta: 0
    };
  }

  function hasOverlap(slots, startMin, endMin) {
    for (const s of slots) {
      if (startMin < s.endMin && endMin > s.startMin) return true;
    }
    return false;
  }

  function findBestMealSlot(mealType, park, anchors, effectiveStart, endMin, crowdRate, preferredId, lastAreaId) {
    let winStart, winEnd, peakStart, peakEnd, baseDur;
    if (mealType === "lunch") {
      winStart = 10 * 60 + 45;
      winEnd = 14 * 60 + 30;
      peakStart = 11 * 60 + 45;
      peakEnd = 13 * 60 + 15;
      baseDur = 40;
    } else if (mealType === "dinner") {
      winStart = 16 * 60 + 45;
      winEnd = 20 * 60 + 15;
      peakStart = 17 * 60 + 45;
      peakEnd = 19 * 60 + 0;
      baseDur = 40;
    } else {
      winStart = 14 * 60 + 30;
      winEnd = 16 * 60 + 30;
      peakStart = 15 * 60;
      peakEnd = 15 * 60 + 45;
      baseDur = 25;
    }

    const searchStart = Math.max(effectiveStart, winStart);
    const searchEnd = Math.min(endMin, winEnd);
    if (searchEnd - searchStart < 30) return null;

    // Select restaurant
    let candidates = park.restaurants.filter((r) => r.meals.includes(mealType));
    if (!candidates.length) candidates = park.restaurants.slice();

    let restaurant = null;
    if (preferredId && preferredId !== "auto") {
      restaurant = park.restaurants.find((r) => r.id === preferredId) || null;
    }
    if (!restaurant) {
      let bestRScore = -Infinity;
      for (const r of candidates) {
        let score = 0;
        if (crowdRate >= 55 && r.mobileOrder) score += 28;
        if (r.mobileOrder) score += 10;
        score -= r.baseWait * 0.8;
        if (lastAreaId) {
          score -= DisneyApp.getWalkMinutes(park.id, lastAreaId, r.areaId) * 0.9;
        }
        if (score > bestRScore) {
          bestRScore = score;
          restaurant = r;
        }
      }
    }

    const mealWait = Math.max(
      5,
      Math.round(
        (restaurant.baseWait * Math.pow(crowdRate / 50, 1.1) * (restaurant.mobileOrder ? 0.65 : 1.0)) / 5
      ) * 5
    );
    const dur = Math.max(25, Math.min(55, restaurant.durationMin || baseDur));

    let bestSlot = null;
    let bestSlotScore = -Infinity;

    for (let t = searchStart; t + dur <= searchEnd; t += 15) {
      const slotEnd = t + dur;
      if (hasOverlap(anchors, t, slotEnd)) continue;

      let score = 100;
      // Penalize peak dining rush
      const mid = t + dur / 2;
      if (mid >= peakStart && mid <= peakEnd) {
        score -= 45;
      } else {
        score += 20;
      }

      // Bonus for sitting nicely adjacent to a parade anchor (minimizing wasted gap)
      for (const a of anchors) {
        const gapBefore = a.startMin - slotEnd;
        const gapAfter = t - a.endMin;
        if ((gapBefore >= 5 && gapBefore <= 20) || (gapAfter >= 5 && gapAfter <= 20)) {
          score += 18;
        }
      }

      // Slight preference for earlier off-peak lunch (11:00-11:30) or earlier dinner (17:00-17:30)
      if (mealType === "lunch" && t < 11 * 60 + 30) score += 12;
      if (mealType === "dinner" && t < 17 * 60 + 40) score += 12;

      if (score > bestSlotScore) {
        bestSlotScore = score;
        bestSlot = { startMin: t, endMin: slotEnd };
      }
    }

    if (!bestSlot) return null;

    const isOffPeak = bestSlot.startMin + dur / 2 < peakStart || bestSlot.startMin + dur / 2 > peakEnd;
    const reasonParts = [];
    if (isOffPeak) reasonParts.push("混雑ピークを避けた狙い目タイム");
    if (restaurant.mobileOrder) reasonParts.push("モバイルオーダー対応で待ち時間短縮");
    if (!reasonParts.length) reasonParts.push("パレード・移動動線に合わせた食事タイミング");

    const titleLabel =
      mealType === "lunch" ? "ランチ" : mealType === "dinner" ? "ディナー" : "カフェ休憩";

    return {
      id: "meal_" + mealType + "_" + restaurant.id,
      type: "meal",
      mealType,
      title: `${titleLabel}：${restaurant.name}`,
      restaurant,
      areaId: restaurant.areaId,
      x: restaurant.x,
      y: restaurant.y,
      lat: restaurant.lat,
      lng: restaurant.lng,
      startMin: bestSlot.startMin,
      endMin: bestSlot.endMin,
      waitMin: mealWait,
      durationMin: dur,
      mobileOrder: restaurant.mobileOrder,
      priceLabel: restaurant.priceLabel,
      cuisine: restaurant.cuisine,
      reason: reasonParts.join("・"),
      tip: restaurant.tip
    };
  }

  function generatePlan(options) {
    const parkId = options.parkId || "tdl";
    const park = DisneyApp.PARKS[parkId];
    if (!park) return null;

    const crowdRate = Math.max(10, Math.min(100, Number(options.crowdRate ?? 55)));
    const startMin = Number(options.startMin ?? 9 * 60);
    const endMin = Number(options.endMin ?? 21 * 60);
    const nowMin = Number(options.nowMin ?? 11 * 60);
    const fromNow = Boolean(options.fromNow);
    const style = options.style || "balanced";
    const useDPA = options.useDPA !== false;
    const usePP = options.usePP !== false;
    const selectedParadeIds = new Set(options.selectedParadeIds || []);
    const mustRideIds = new Set(options.mustRideIds || []);
    const completedIds = new Set(options.completedIds || []);
    const liveState = options.liveState || {};

    const effectiveStart = fromNow
      ? Math.max(startMin, Math.min(endMin - 30, Math.ceil(nowMin / 5) * 5))
      : startMin;
    const referenceNowMin = fromNow ? nowMin : effectiveStart;

    const activeParades = park.parades.filter((p) => selectedParadeIds.has(p.id));

    // Step 1: Fixed anchors for selected parades / shows & user custom events
    const anchors = [];
    const sortedParades = activeParades.slice().sort((a, b) => a.startMin - b.startMin);

    for (const p of sortedParades) {
      const showEnd = p.startMin + p.durationMin;
      if (showEnd <= effectiveStart + 10 || p.startMin >= endMin - 10) continue;
      if (completedIds.has(p.id)) continue;

      const scaleHold = Math.round(p.baseHoldMin * (0.65 + (crowdRate / 100) * 0.8));
      const holdMin = Math.max(15, Math.min(55, scaleHold));
      let anchorStart = Math.max(effectiveStart, p.startMin - holdMin);
      const anchorEnd = Math.min(endMin, showEnd);

      // Avoid overlap with prior anchor
      for (const prev of anchors) {
        if (anchorStart < prev.endMin + 5) {
          anchorStart = Math.min(p.startMin - 5, prev.endMin + 5);
        }
      }
      if (anchorEnd - anchorStart < 15) continue;

      const actualHold = Math.max(0, p.startMin - anchorStart);
      anchors.push({
        id: p.id,
        type: "parade",
        category: p.category,
        title: p.name,
        areaId: p.areaId,
        x: p.x,
        y: p.y,
        lat: p.lat,
        lng: p.lng,
        startMin: anchorStart,
        showStartMin: p.startMin,
        endMin: anchorEnd,
        waitMin: actualHold,
        durationMin: p.durationMin,
        reason: `混雑率${Math.round(crowdRate)}%想定で${actualHold}分前待機を確保`,
        tip: p.tip
      });
    }

    const customEvents = Array.isArray(options.customEvents) ? options.customEvents : [];
    for (const ce of customEvents) {
      if (!ce || completedIds.has(ce.id)) continue;
      const ceStart = Number(ce.startMin);
      const ceDur = Math.max(10, Number(ce.durationMin || 30));
      const ceEnd = ceStart + ceDur;
      if (ceEnd <= effectiveStart + 5 || ceStart >= endMin - 5) continue;

      const areaObj = DisneyApp.getArea(parkId, ce.areaId) || park.areas[0];
      const clampedStart = Math.max(effectiveStart, ceStart);
      const clampedEnd = Math.min(endMin, ceEnd);
      if (clampedEnd - clampedStart < 10) continue;

      const itemType = ce.type === "meal" || ce.type === "ride" ? ce.type : "parade";
      const anchorObj = {
        id: ce.id,
        type: itemType,
        title: ce.title,
        areaId: areaObj.id,
        x: areaObj.x,
        y: areaObj.y,
        lat: areaObj.lat,
        lng: areaObj.lng,
        startMin: clampedStart,
        endMin: clampedEnd,
        waitMin: 0,
        durationMin: clampedEnd - clampedStart,
        isCustom: true,
        reason: "ユーザー追加のカスタム予定"
      };
      if (itemType === "parade") {
        anchorObj.showStartMin = clampedStart;
      }
      anchors.push(anchorObj);
    }
    anchors.sort((a, b) => a.startMin - b.startMin);

    // Step 2: Smart off-peak meals
    const mealItems = [];
    const mealConfigs = [
      { key: "lunch", enabled: options.includeLunch !== false, pref: options.preferredLunchId },
      { key: "snack", enabled: Boolean(options.includeSnack), pref: "auto" },
      { key: "dinner", enabled: options.includeDinner !== false, pref: options.preferredDinnerId }
    ];

    for (const mc of mealConfigs) {
      const mealIdPrefix = "meal_" + mc.key + "_";
      const alreadyDone = Array.from(completedIds).some((id) => id.startsWith(mealIdPrefix));
      if (!mc.enabled || alreadyDone) continue;

      const combinedAnchors = anchors.concat(mealItems).sort((a, b) => a.startMin - b.startMin);
      const slot = findBestMealSlot(
        mc.key,
        park,
        combinedAnchors,
        effectiveStart,
        endMin,
        crowdRate,
        mc.pref,
        options.startAreaId || park.entrance.areaId
      );
      if (slot) {
        mealItems.push(slot);
      }
    }

    const allAnchors = anchors.concat(mealItems).sort((a, b) => a.startMin - b.startMin);

    // Step 3: Fill gaps between anchors with greedy + lookahead ride optimization
    const timeline = [];
    let currentTime = effectiveStart;
    let currentAreaId = options.startAreaId || park.entrance.areaId;
    const visitedRideIds = new Set(completedIds);

    let dpaRemaining = useDPA ? 2 : 0;
    let ppRemaining = usePP ? 2 : 0;
    let savedWaitMin = 0;

    // Precompute daily average waits per ride for bargain detection
    const dailyAvgWait = {};
    for (const attr of park.attractions) {
      let sum = 0;
      let cnt = 0;
      for (let t = 9 * 60; t <= 20 * 60; t += 120) {
        const pred = predictWait(attr, t, crowdRate, null, referenceNowMin, activeParades);
        if (pred.wait !== null) {
          sum += pred.wait;
          cnt += 1;
        }
      }
      dailyAvgWait[attr.id] = cnt > 0 ? sum / cnt : attr.baseWait;
    }

    function fillGap(gapEnd, nextAnchor) {
      let safetyCounter = 0;
      while (currentTime < gapEnd - 15 && safetyCounter < 25) {
        safetyCounter += 1;
        const remainingGap = gapEnd - currentTime;
        let bestCandidate = null;
        let bestScore = -Infinity;

        for (const attr of park.attractions) {
          if (visitedRideIds.has(attr.id)) continue;

          const walkMin = timeline.length === 0 ? 5 : DisneyApp.getWalkMinutes(parkId, currentAreaId, attr.areaId);
          const arrivalTime = currentTime + walkMin;
          if (arrivalTime >= gapEnd - 10) continue;

          const pred = predictWait(attr, arrivalTime, crowdRate, liveState, referenceNowMin, activeParades);
          if (pred.status === "DOWN" || pred.wait === null) continue;

          // Check whether DPA or PP should be used strategically
          let passUsed = null;
          let effectiveWait = pred.wait;
          let passSaved = 0;

          if (attr.passType === "DPA" && dpaRemaining > 0 && pred.wait >= 60) {
            passUsed = "DPA";
            effectiveWait = 10;
            passSaved = pred.wait - 10;
          } else if (attr.passType === "PP" && ppRemaining > 0 && pred.wait >= 35) {
            passUsed = "PP";
            effectiveWait = 10;
            passSaved = pred.wait - 10;
          }

          const rideTotal = walkMin + effectiveWait + attr.durationMin;
          if (arrivalTime + effectiveWait + attr.durationMin > gapEnd) continue;

          // Score calculation
          let score = attr.popularity * 12;

          if (mustRideIds.has(attr.id)) {
            score += 140;
          }

          // Style affinity
          if (style === "thrill") {
            score += attr.thrill * 16;
          } else if (style === "family") {
            if (attr.thrill <= 2) score += 26;
            else if (attr.thrill >= 4) score -= 24;
          } else if (style === "show_food") {
            if (attr.indoor) score += 14;
            if (attr.thrill <= 3) score += 10;
          } else {
            // balanced
            score += attr.popularity * 2;
          }

          // Bargain bonus: predicted wait lower than daily average
          const avg = dailyAvgWait[attr.id] || attr.baseWait;
          const bargain = avg - pred.wait;
          if (bargain > 0 && !passUsed) {
            score += Math.min(35, bargain * 1.1);
          }

          // Parade-dip bonus
          const paradeActive = isMajorParadeActive(arrivalTime, activeParades);
          if (paradeActive && attr.popularity >= 8) {
            score += 22;
          }

          // Morning rush bonus for morning_spike rides
          if (arrivalTime < 10 * 60 + 30 && attr.curve === "morning_spike") {
            score += 24;
          }

          // Pass boost
          if (passUsed) {
            score += 40 + passSaved * 0.4;
          }

          // Wait penalty & walk penalty
          score -= effectiveWait * 1.05;
          score -= walkMin * 2.2;

          // Lookahead toward next anchor area as gap narrows
          if (nextAnchor && remainingGap < 90) {
            const walkToNext = DisneyApp.getWalkMinutes(parkId, attr.areaId, nextAnchor.areaId);
            score -= walkToNext * 1.4;
          }

          if (score > bestScore) {
            bestScore = score;
            bestCandidate = {
              attr,
              walkMin,
              arrivalTime,
              pred,
              effectiveWait,
              passUsed,
              passSaved,
              paradeActive
            };
          }
        }

        if (!bestCandidate) {
          break;
        }

        const c = bestCandidate;
        visitedRideIds.add(c.attr.id);
        if (c.passUsed === "DPA") dpaRemaining -= 1;
        if (c.passUsed === "PP") ppRemaining -= 1;
        savedWaitMin += c.passSaved;

        const finishTime = c.arrivalTime + c.effectiveWait + c.attr.durationMin;

        // Build concise Japanese reason
        const reasons = [];
        if (c.passUsed === "DPA") {
          reasons.push(`DPA活用で約${c.passSaved}分短縮`);
        } else if (c.passUsed === "PP") {
          reasons.push(`PP活用で約${c.passSaved}分短縮`);
        } else if (c.paradeActive) {
          reasons.push("パレード開催中の穴場タイム");
        } else if (c.arrivalTime < 10 * 60 + 15 && c.attr.popularity >= 9) {
          reasons.push("朝イチの待ち時間上昇前に攻略");
        } else if (c.pred.wait <= 20) {
          reasons.push(`待ち時間${c.pred.wait}分の空き時間狙い`);
        } else if (mustRideIds.has(c.attr.id)) {
          reasons.push("「乗りたい」優先ターゲット");
        }

        if (c.walkMin <= 4 && timeline.length > 0) {
          reasons.push("同エリア連続で移動ロスカット");
        } else if (nextAnchor && DisneyApp.getWalkMinutes(parkId, c.attr.areaId, nextAnchor.areaId) <= 5) {
          reasons.push(`次の予定(${nextAnchor.type === "meal" ? "食事" : "ショー"})近くへ移動`);
        }

        timeline.push({
          id: c.attr.id,
          type: "ride",
          title: c.attr.name,
          attraction: c.attr,
          areaId: c.attr.areaId,
          x: c.attr.x,
          y: c.attr.y,
          lat: c.attr.lat,
          lng: c.attr.lng,
          walkMinFromPrev: c.walkMin,
          startMin: c.arrivalTime,
          endMin: finishTime,
          waitMin: c.effectiveWait,
          standbyWaitMin: c.pred.wait,
          durationMin: c.attr.durationMin,
          passUsed: c.passUsed,
          passSaved: c.passSaved,
          liveDelta: c.pred.delta || 0,
          isLiveBlended: c.pred.isLiveBlended,
          mustRide: mustRideIds.has(c.attr.id),
          reason: reasons.slice(0, 2).join("・") || "混雑バランスと動線を最適化"
        });

        currentTime = finishTime;
        currentAreaId = c.attr.areaId;
      }
    }

    for (const anchor of allAnchors) {
      fillGap(anchor.startMin, anchor);

      const walkMin = timeline.length === 0 ? 5 : DisneyApp.getWalkMinutes(parkId, currentAreaId, anchor.areaId);
      const itemCopy = Object.assign({}, anchor, {
        walkMinFromPrev: walkMin
      });
      timeline.push(itemCopy);
      currentTime = Math.max(currentTime, anchor.endMin);
      currentAreaId = anchor.areaId;
    }

    // Fill tail after last anchor until endMin
    fillGap(endMin, null);

    // Step 4: Summary metrics
    let rideCount = 0;
    let mealCount = 0;
    let paradeCount = 0;
    let totalWaitMin = 0;
    let totalWalkMin = 0;

    for (const item of timeline) {
      totalWalkMin += item.walkMinFromPrev || 0;
      if (item.type === "ride") {
        rideCount += 1;
        totalWaitMin += item.waitMin || 0;
      } else if (item.type === "meal") {
        mealCount += 1;
      } else if (item.type === "parade") {
        paradeCount += 1;
      }
    }

    const walkKm = Number(((totalWalkMin * 65) / 1000).toFixed(1));

    // Hourly forecast 09..21
    const hourlyForecast = [];
    for (let h = 9; h <= 21; h++) {
      const t = h * 60;
      const pct = DisneyApp.hourlyCrowdCurve(t, crowdRate);
      const hasParade = activeParades.some(
        (p) => t >= p.startMin - 15 && t <= p.startMin + p.durationMin
      );
      hourlyForecast.push({ hour: h, pct, hasParade });
    }

    return {
      parkId,
      crowdRate,
      effectiveStart,
      endMin,
      timeline,
      summary: {
        rideCount,
        mealCount,
        paradeCount,
        totalWaitMin,
        savedWaitMin,
        totalWalkMin,
        walkKm
      },
      hourlyForecast
    };
  }

  function diffPlans(prevPlan, nextPlan) {
    if (!prevPlan || !nextPlan || prevPlan.parkId !== nextPlan.parkId) return [];
    const messages = [];

    const prevRides = prevPlan.timeline.filter((i) => i.type === "ride");
    const nextRides = nextPlan.timeline.filter((i) => i.type === "ride");

    const prevMap = new Map(prevRides.map((r, idx) => [r.id, { item: r, idx }]));
    const nextMap = new Map(nextRides.map((r, idx) => [r.id, { item: r, idx }]));

    // Check dropped rides
    for (const [id, info] of prevMap.entries()) {
      if (!nextMap.has(id)) {
        messages.push(`「${info.item.title}」を今回のルートから外しました（休止・混雑変動による再編）`);
      }
    }

    // Check newly added rides
    for (const [id, info] of nextMap.entries()) {
      if (!prevMap.has(id)) {
        messages.push(`「${info.item.title}」(${formatTime(info.item.startMin)}〜) をルートに追加しました`);
      }
    }

    // Check major timing/order shifts
    for (const [id, nextInfo] of nextMap.entries()) {
      const prevInfo = prevMap.get(id);
      if (!prevInfo) continue;
      const timeShift = nextInfo.item.startMin - prevInfo.item.startMin;
      if (Math.abs(timeShift) >= 20 && messages.length < 4) {
        const dir = timeShift > 0 ? `${timeShift}分後ろ` : `${Math.abs(timeShift)}分前`;
        messages.push(`「${nextInfo.item.title}」の予定時刻を${dir} (${formatTime(nextInfo.item.startMin)}) へ調整`);
      }
    }

    if (messages.length === 0 && prevPlan.summary.totalWaitMin !== nextPlan.summary.totalWaitMin) {
      const diffWait = nextPlan.summary.totalWaitMin - prevPlan.summary.totalWaitMin;
      if (diffWait !== 0) {
        messages.push(
          diffWait > 0
            ? `最新待ち時間反映：合計待ち見込み +${diffWait}分`
            : `最新待ち時間反映：合計待ち見込み ${diffWait}分短縮！`
        );
      }
    }

    return messages.slice(0, 3);
  }

  DisneyApp.Planner = {
    normalizeName,
    formatTime,
    matchLiveData,
    predictWait,
    generatePlan,
    diffPlans
  };
})(window);
