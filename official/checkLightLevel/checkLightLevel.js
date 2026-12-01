/* globals on findObjs getObj playerIsGM log sendChat PathMath Plugger */
var API_Meta = API_Meta || {};
API_Meta.checkLightLevel = { offset: Number.MAX_SAFE_INTEGER, lineCount: -1 };
{ try { throw new Error(''); } catch (e) { API_Meta.checkLightLevel.offset = (parseInt(e.stack.split(/\n/)[1].replace(/^.*:(\d+):.*$/, '$1'), 10) - (13)); } }

const checkLightLevel = (() => { //eslint-disable-line no-unused-vars

  const scriptName = 'checkLightLevel',
    scriptVersion = '0.5.1',
    // 0.5.1 - Walls drawn with the current tools (pathv2) and closed doors now block light.
    //         One-way wall angle comparison wraps correctly at +/-180 degrees.
    debugLogging = false,
    consolePassthrough = true;  // set to false if you want debug logs sent to the Roll20 API console (yuck)

  const debug = (() => {
    const send = (logLevel, ...msgs) => {
      if (!debugLogging) return;
      if (consolePassthrough) {
        console[logLevel](...msgs);
      }
      else {
        msgs.forEach(msg => log(msg));
      }
    }
    return {
      log: (...msgs) => send('log', ...msgs),
      info: (...msgs) => send('info', ...msgs),
      warn: (...msgs) => send('warn', ...msgs),
      error: (...msgs) => send('error', ...msgs)
    }
  })();

  /**
   * @param {object[]} selected array of simple token objects
   * @returns {object[] | null} array of actual token objects
   */
  const getSelectedTokens = (selected) => {
    const selectedIds = selected && selected.length ? selected.map(sel => sel._id) : null
    return selectedIds ? selectedIds.map(id => getObj('graphic', id)) : null;
  }

  /**
   * @param {object} token token object
   * @returns {object|null} page object
   */
  const getPageOfToken = (token) => token && token.id ? getObj('page', token.get('_pageid')) : null;

  /**
   * @param {object} point1 { x: number, y: number }
   * @param {object} point2 { x: number, y: number }
   * @returns 
   */
  const getSeparation = (point1, point2) => {
    const delta = { x: point1.x - point2.x, y: point1.y - point2.y },
    distance = Math.sqrt(delta.x**2 + delta.y**2);
    return distance;
  }

  /**
   * @param {object} token1 token object
   * @param {object} token2 token object
   * @returns {number} separation in pixels
   */
  const getTokenSeparation = (token1, token2) => {
    if (!token1 || !token2) return;
    const pos1 = { x: parseInt(token1.get('left')), y: parseInt(token1.get('top')) },
      pos2 = { x: parseInt(token2.get('left')), y: parseInt(token2.get('top')) };
    if (![pos1.x, pos1.y, pos2.x, pos2.y].reduce((valid, val) => (valid === true && Number.isSafeInteger(val)) ? true : false, true)) return null;
    return getSeparation(pos1, pos2);
  }

  /**
   * @param {number} feetValue distance in feet
   * @param {object} page map page object
   * @returns {number|null} pixel distance
   */
  const feetToPixels = (feetValue, page) => {
    if (!page) return null;
    const gridPixelMultiplier = page.get('snapping_increment'),
      gridUnitScale = page.get('scale_number');
    const pixelValue = feetValue/gridUnitScale*(gridPixelMultiplier*70);
    debug.info(`Pixel distance: ${pixelValue}`);
    return pixelValue;
  }

  /**
   * @param {object} page map page object
   * @returns {boolean}
   */
  const checkGlobalIllumination = (page) => {
    if (!page || !page.id) return false;
    return page.get('daylight_mode_enabled') ? parseFloat(page.get('daylightModeOpacity')) : false;
  }

  /**
   * Check if a one way wall is allowing light through in the correct direction
   * @param {object} segment path segment
   * @param {number} lightFlowAngle 
   * @param {boolean} oneWayReversed 
   * @returns {boolean}
   */
  const isOneWayAndTransparent = (segment, lightFlowAngle, oneWayReversed) => {
    if (!segment || segment.length < 2) return;
    const delta = { x: segment[1][0] - segment[0][0], y: segment[0][1] - segment[1][1] }
    const segmentAngle = getAngleFromX(delta.x, delta.y);
    debug.info(`Segment angle is ${segmentAngle}`);
    const transparencyAngle = oneWayReversed
      ? segmentAngle - 90
      : segmentAngle + 90;
    // Wrap the difference into 0-180 so angles either side of the +/-180 boundary compare correctly
    const rawDifference = Math.abs(transparencyAngle - lightFlowAngle) % 360;
    const angleDifference = rawDifference > 180 ? 360 - rawDifference : rawDifference;
    debug.warn(`Transparency diff ${angleDifference}`);
    return angleDifference < 90 ? true : false;
  }

  /**
   * @param {number} rads radians
   * @returns {number} degrees
   */
  const toDegrees = (rads) => rads*180/Math.PI;

  /**
   * Get the angle from the x axis to the line drawn to (x,y) from origin
   * @param {number} x 
   * @param {number} y 
   * @returns {number} radians
   */
  const getAngleFromX = (x, y) => toDegrees(Math.atan2(y, x));

  /**
   * Check for LOS blocking walls between token and light source
   * @param {object} token1 token object
   * @param {object} token2 token object
   * @param {number} range pixel range
   * @param {object} page map page object
   * @returns {null|object} returns null if no LOS block, or first path object which blocks the light source
   */
  /**
   * Turn a list of [x, y] vertices into consecutive segments
   * @param {number[][]} vertices page coordinates
   * @param {boolean} closed join the last vertex back to the first
   * @returns {number[][][]} array of [[x1, y1], [x2, y2]]
   */
  const verticesToSegments = (vertices, closed) => {
    const segments = [];
    for (let i=0; i<vertices.length - 1; i++) segments.push([vertices[i], vertices[i+1]]);
    if (closed && vertices.length > 2) segments.push([vertices[vertices.length - 1], vertices[0]]);
    return segments;
  }

  /**
   * Segments for a legacy 'path' wall. Vertices are relative to the bounding box,
   * whose centre is at left/top.
   * @param {object} path Roll20 path object
   * @returns {number[][][]}
   */
  const getLegacyPathSegments = (path) => {
    let pathData;
    try { pathData = JSON.parse(path.get('path')); } catch(e) { debug.error(e) }
    if (!Array.isArray(pathData) || !pathData.length) return [];
    const pathTop = path.get('top') - (path.get('height')/2),
      pathLeft = path.get('left') - (path.get('width')/2);
    const vertices = pathData
      .filter(vertex => vertex.length >= 3)
      .map(vertex => [ vertex[1] + pathLeft, vertex[2] + pathTop ]);
    return verticesToSegments(vertices, false);
  }

  /**
   * Segments for a 'pathv2' wall. Points are relative; the centre of their bounding box
   * sits at x/y on the page, and rotation (degrees, clockwise) turns around that centre.
   * Shapes: 'pol' polyline, 'free' freehand, 'rec' rectangle, 'eli' ellipse.
   * @param {object} path Roll20 pathv2 object
   * @returns {number[][][]}
   */
  const getPathV2Segments = (path) => {
    let points;
    try { points = JSON.parse(path.get('points')); } catch(e) { debug.error(e) }
    if (!Array.isArray(points) || points.length < 2) return [];
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    const centre = { x: (minX + maxX)/2, y: (minY + maxY)/2 },
      halfW = (maxX - minX)/2, halfH = (maxY - minY)/2;
    const shape = path.get('shape');
    let local, closed = false;
    if (shape === 'rec') {
      local = [[-halfW, -halfH], [halfW, -halfH], [halfW, halfH], [-halfW, halfH]];
      closed = true;
    }
    else if (shape === 'eli') {
      const steps = 32;
      local = [];
      for (let i=0; i<steps; i++) {
        const a = (i/steps) * Math.PI * 2;
        local.push([halfW * Math.cos(a), halfH * Math.sin(a)]);
      }
      closed = true;
    }
    else {
      local = points.map(p => [p[0] - centre.x, p[1] - centre.y]);
    }
    const rad = (parseFloat(path.get('rotation')) || 0) * Math.PI / 180,
      cos = Math.cos(rad), sin = Math.sin(rad),
      originX = parseFloat(path.get('x')) || 0,
      originY = parseFloat(path.get('y')) || 0;
    const vertices = local.map(p => [
      originX + p[0]*cos - p[1]*sin,
      originY + p[0]*sin + p[1]*cos
    ]);
    return verticesToSegments(vertices, closed);
  }

  /**
   * Segment for a closed door. Doors are stored with an inverted y axis (y is negative),
   * and the handles are offsets from x/y in that same space.
   * Windows are not included: Roll20 windows let light through.
   * @param {object} door Roll20 door object
   * @returns {number[][][]}
   */
  const getDoorSegments = (door) => {
    if (door.get('isOpen')) return [];
    let handles = door.get('path');
    if (typeof handles === 'string') {
      try { handles = JSON.parse(handles); } catch(e) { debug.error(e); return []; }
    }
    if (!handles || !handles.handle0 || !handles.handle1) return [];
    const x = parseFloat(door.get('x')) || 0,
      y = parseFloat(door.get('y')) || 0,
      ySign = y < 0 ? -1 : 1;
    const toPage = h => [ x + h.x, ySign * (y + h.y) ];
    return [[ toPage(handles.handle0), toPage(handles.handle1) ]];
  }

  /**
   * Proper segment intersection test (touching counts as an intersection)
   * @param {number[][]} a [[x1, y1], [x2, y2]]
   * @param {number[][]} b [[x1, y1], [x2, y2]]
   * @returns {boolean}
   */
  const segmentsIntersect = (a, b) => {
    const orient = (p, q, r) => {
      const v = (q[1] - p[1]) * (r[0] - q[0]) - (q[0] - p[0]) * (r[1] - q[1]);
      return Math.abs(v) < 1e-9 ? 0 : (v > 0 ? 1 : 2);
    };
    const onSegment = (p, q, r) => q[0] <= Math.max(p[0], r[0]) && q[0] >= Math.min(p[0], r[0])
      && q[1] <= Math.max(p[1], r[1]) && q[1] >= Math.min(p[1], r[1]);
    const o1 = orient(a[0], a[1], b[0]), o2 = orient(a[0], a[1], b[1]),
      o3 = orient(b[0], b[1], a[0]), o4 = orient(b[0], b[1], a[1]);
    if (o1 !== o2 && o3 !== o4) return true;
    if (o1 === 0 && onSegment(a[0], b[0], a[1])) return true;
    if (o2 === 0 && onSegment(a[0], b[1], a[1])) return true;
    if (o3 === 0 && onSegment(b[0], a[0], b[1])) return true;
    if (o4 === 0 && onSegment(b[0], a[1], b[1])) return true;
    return false;
  }

  /**
   * Check for LOS blocking walls between token and light source
   * @param {object} token1 token object
   * @param {object} token2 token object
   * @param {number} range pixel range
   * @param {object} page map page object
   * @returns {null|object} returns null if no LOS block, or first path/door object which blocks the light source
   */
  const checkLineOfSight = (token1, token2, range, page) => {
    const pos1 = { x: parseInt(token1.get('left')), y: parseInt(token1.get('top')) },
      pos2 = { x: parseInt(token2.get('left')), y: parseInt(token2.get('top')) };
    const losSegment = [[pos1.x, pos1.y], [pos2.x, pos2.y]];
    const blockers = [
      ...findObjs({ type: 'path', pageid: page.id, layer: 'walls' })
        .filter(path => path.get('barrierType') !== 'transparent')
        .map(path => ({ obj: path, segments: getLegacyPathSegments(path), barrierType: path.get('barrierType') })),
      ...findObjs({ type: 'pathv2', pageid: page.id, layer: 'walls' })
        .filter(path => path.get('barrierType') !== 'transparent')
        .map(path => ({ obj: path, segments: getPathV2Segments(path), barrierType: path.get('barrierType') })),
      ...findObjs({ type: 'door', pageid: page.id })
        .map(door => ({ obj: door, segments: getDoorSegments(door), barrierType: 'wall' }))
    ];
    for (let i=0; i<blockers.length; i++) {
      const { obj, segments, barrierType } = blockers[i];
      const isOneWayWall = barrierType === 'oneWay',
        oneWayReversed = isOneWayWall ? obj.get('oneWayReversed') : null,
        lightFlowAngle = isOneWayWall ? getAngleFromX(pos1.x - pos2.x, pos2.y - pos1.y) : null;
      for (let w=0; w<segments.length; w++) {
        const skipOneWaySegment = isOneWayWall ? isOneWayAndTransparent(segments[w], lightFlowAngle, oneWayReversed) : false;
        if (skipOneWaySegment) {
          debug.info('Skipping segment due to one-way transparency');
          continue;
        }
        if (segmentsIntersect(segments[w], losSegment)) {
          debug.info(`Found intersect, skipping light source`, obj);
          return obj;
        }
      }
    }
    return null;
  }

  /**
   * Use cubic fade out to approximate the light level in dim light at different ranges
   * @param {number} tokenSeparation - pixel distance, center to center
   * @param {number} dimLightRadius - pixel radius of dim light from the emitter
   * @param {number} brightLightRadius - pixel radius of bright light from the emitter
   * @returns {number} - light level multiplier, 0 - 1
   */
  const getDimLightFalloff = (tokenSeparation, dimLightRadius, brightLightRadius, gridPixelSize) => {
    const dimLightOnlyRadius = (dimLightRadius - brightLightRadius) + gridPixelSize/2,
      tokenDimLightDistance = tokenSeparation - brightLightRadius;
    const lightLevelWithFalloff = (1-(tokenDimLightDistance/dimLightOnlyRadius)**3) * 0.5;
    return lightLevelWithFalloff;
  }

  /**
   * @param {object} token token object
   * @returns {number} average radius in pixels
   */
  const getTokenAverageRadius = (token) => {
    return (parseInt(token.get('height'))||0 + parseInt(token.get('width'))||0)*0.66;
  }

  /**
   * @param {object} token token object
   * @returns {LitBy}
   */
  const checkLightLevelOfToken = (token) => {
    if (typeof(PathMath) !== 'object') return { err: `Aborted - This script requires PathMath.` };
    const tokenPage = getPageOfToken(token),
      litBy = { bright: false, dim: [], daylight: false, total: 0, partial: true };
    const gridPixelSize = tokenPage.get('snapping_increment') * 70;
    const tokenAverageRadius = getTokenAverageRadius(token);
    if (!tokenPage || !tokenPage.id) return { err: `Couldn't find token or token page.` };
    litBy.daylight = checkGlobalIllumination(tokenPage);
    if (litBy.daylight) litBy.total += litBy.daylight;
    const allTokens = findObjs({ type: 'graphic', _pageid: tokenPage.id }),
      allLightTokens = allTokens.filter(token => (token.get('emits_bright_light') || token.get('emits_low_light')) && token.get('layer') !== 'gmlayer');
    for (let i=0; i<allLightTokens.length; i++) {
      if (litBy.bright || litBy.total >= 1) break;
      const tokenSeparation = getTokenSeparation(token, allLightTokens[i]),
        losBlocked = checkLineOfSight(token, allLightTokens[i], tokenSeparation, tokenPage);
      if (losBlocked) {
        continue;
      }
      const brightRangeFeet = allLightTokens[i].get('emits_bright_light')
        ? allLightTokens[i].get('bright_light_distance')
        : 0;
      const dimRangeFeet = allLightTokens[i].get('emits_low_light')
          ? allLightTokens[i].get('low_light_distance')
          : 0;
      const brightRange = feetToPixels(brightRangeFeet, tokenPage),
        dimRange = feetToPixels(dimRangeFeet, tokenPage),
        brightRangePartial = brightRange + tokenAverageRadius,
        dimRangePartial = dimRange + tokenAverageRadius;
      if (brightRange == null && dimRange == null) continue;
      if (brightRange && tokenSeparation <= brightRangePartial) {
        litBy.bright = true;
        litBy.total = 1;
        if (tokenSeparation <= brightRange) litBy.partial = false;
        break;
      }
      else if (dimRange && tokenSeparation <= dimRangePartial) {
        litBy.dim.push(allLightTokens[i]);
        litBy.total += getDimLightFalloff(tokenSeparation, dimRangePartial, brightRangePartial, gridPixelSize);
        if (tokenSeparation <= dimRange) litBy.partial = false;
      }
    }
    litBy.total = Math.min(litBy.total, 1);
    return { litBy };
  }
    
  const handleInput = (msg) => {
    if (msg.type === 'api' && /!checklight/i.test(msg.content) && playerIsGM(msg.playerid)) {
      const tokens = getSelectedTokens(msg.selected || []);
      if (!tokens || !tokens.length) return postChat(`Nothing selected.`);
      if (!tokenPageHasDynamicLighting) return postChat(`Token's page does not have dynamic lighting.`);
      tokens.forEach(token => {
        const { litBy, err } = checkLightLevelOfToken(token),
          tokenName = token.get('name') || 'Nameless Token';
        if (err) {
          postChat(err);
          return;
        }
        let messages = [];
        const partialString = litBy.daylight || !litBy.partial
          ? ''
          : 'partially ';
        if (litBy.daylight) messages.push(`${tokenName} is in ${(litBy.daylight*100).toFixed(0)}% global light.`);
        if (litBy.bright) messages.push(`${tokenName} is ${partialString}in direct bright light.`);
        else if (litBy.dim.length) messages.push(`${tokenName} is ${partialString}in ${litBy.total >= 1 ? `at least ` : ''}${litBy.dim.length} sources of dim light.`);
        else if (!litBy.daylight) messages.push(`${tokenName} is in darkness.`);
        if (!litBy.bright && litBy.total > 0) messages.push(`${tokenName} is ${partialString}in ${parseInt(litBy.total*100)}% total light level.`)
        if (messages.length) {
          let opacity = litBy.bright ? 1
            : litBy.total > 0.2 ? litBy.total
            : 0.2;
          if (typeof(litBy.daylight) === 'number') opacity = Math.max(litBy.daylight.toFixed(2), opacity);
          const chatMessage = createChatTemplate(token, messages, opacity);
          postChat(chatMessage);
        }
      });
    }
  }

  /**
   * @param {object[]} tokens array of token objects
   * @returns {boolean}
   */
  const tokenPageHasDynamicLighting = (tokens) => {
    const page = getPageOfToken(tokens[0]);
    return page.get('dynamic_lighting_enabled');
  }

  const createChatTemplate = (token, messages, opacity) => {
    return `
      <div class="light-outer" style="background: black; border-radius: 1rem; border: 2px solid #4c4c4c; white-space: nowrap; padding: 0.5rem 0.2rem">
        <div class="light-avatar" style="	display: inline-block!important; width: 20%; padding: 0.5rem;">
          <img src="${token.get('imgsrc')}" style="opacity: ${opacity};"/>
        </div>
        <div class="light-text" style="display: inline-block; color: whitesmoke; vertical-align: middle; width: 75%; white-space: normal;">
          ${messages.reduce((out, msg) => out += `<p>${msg}</p>`, '')}
        </div>
      </div>
      `.replace(/\n/g, '');
  }

  const postChat = (chatText, whisper = 'gm') => {
    const whisperText = whisper ? `/w "${whisper}" ` : '';
    sendChat(scriptName, `${whisperText}${chatText}`, null, { noarchive: true });
  }

  /**
   * @typedef {object} LitBy
   * @property {?boolean} bright - token is lit by bright light, null on error
   * @property {?array} dim - dim light emitters found to be illuminating selected token, null on error
   * @property {?float} daylight - token is in <float between 0 and 1> daylight, false on no daylight, null on error
   * @property {?float} total - total light multiplier from adding all sources, max 1, null on error
   * @property {boolean} partial - token's grid square is not fully lit by any light source
   * @property {?string} err - error message, only on error
   * 
   * @param {string | object} tokenOrTokenId - Roll20 Token object, or token UID string
   * @returns {LitBy}
   */
  const isLitBy = (tokenOrTokenId) => {
    const output = { bright: null, dim: null, daylight: null, total: null }
    const token = tokenOrTokenId && typeof(tokenOrTokenId) === 'object' && tokenOrTokenId.id ? tokenOrTokenId
      : typeof(tokenOrTokenId) === 'string' ? getObj('graphic', tokenOrTokenId)
      : null;
    const { litBy, err } = token && token.id
      ? checkLightLevelOfToken(token)
      : { err: `Could not find token from supplied ID.` };
    Object.assign(output,
      litBy || err
    );
    return output;
  }

  // Meta toolbox plugin
  const checklight = (msg) => {
    const errors = [];
    const tokens = getSelectedTokens(msg.selected),
      token = tokens ? tokens[0] : null;
    if (!token || !token.id) errors.push(`Checklight plugin: No selected token`);
    else {
      const { litBy, err } = checkLightLevelOfToken(token);
      if (litBy) {
        return typeof(litBy.total) === 'number'
          ? parseFloat(litBy.total).toFixed(4)
          : 0;
      }
      else errors.push(err);
    }
    if (errors.length) errors.forEach(e => log(e));
    return '';
  }
  const registerWithMetaToolbox = () => {
    try {
      Plugger.RegisterRule(checklight);
      debug.info(`Registered with Plugger`);
    }
    catch (e) { log(`ERROR Registering ${scriptName} with PlugEval: ${e.message}`); }
  }

  on('ready', () => {
    if (typeof(Plugger) === 'object') registerWithMetaToolbox();
    on('chat:message', handleInput);
    log(`${scriptName} v${scriptVersion}`);
  });

  return { isLitBy }

})();
{ try { throw new Error(''); } catch (e) { API_Meta.checkLightLevel.lineCount = (parseInt(e.stack.split(/\n/)[1].replace(/^.*:(\d+):.*$/, '$1'), 10) - API_Meta.checkLightLevel.offset); } }
/* */
