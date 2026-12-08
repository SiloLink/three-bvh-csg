import { separatedEdges, separatedPoint } from './edgeBounds.js';
import { Vector3, Line3, Triangle } from 'three';
import { ExtendedTriangle } from 'three-mesh-bvh';
import cdt2d from '../libs/cdt2d.js';
import { Pool } from './utils/Pool.js';

// relative tolerance factor — multiplied by the max absolute coordinate
// of the base triangle to get scale-appropriate thresholds
const RELATIVE_EPSILON = 1e-16;

// tolerance for merging nearby vertices (squared distance)
const VERTEX_MERGE_EPSILON = 1e-16;

const _vec = new Vector3();
const _paramPool = new Pool( () => ( { param: 0, index: 0 } ) );
const _vectorPool = new Pool( () => new Vector3() );
const _point2Pool = new Pool( () => [ 0, 0 ] );
const _indexTuplePool = new Pool( () => [ 0, 0, 0 ] );

const edgeBounds = [];
const _edgeCoords = [];
const _edgeDirs = [];
const _paramList = [];
const _convexPolysA = [];
const _convexPolysB = [];

function closestDistSqPointSeg2D( px, py, ax, ay, bx, by ) {

	const dx = bx - ax;
	const dy = by - ay;
	const lenSq = dx * dx + dy * dy;
	let t = lenSq > 0 ? ( ( px - ax ) * dx + ( py - ay ) * dy ) / lenSq : 0;
	if ( t < 0 ) t = 0;
	else if ( t > 1 ) t = 1;
	const qx = ax + dx * t;
	const qy = ay + dy * t;
	const rx = px - qx;
	const ry = py - qy;
	return rx * rx + ry * ry;

}

function segmentIntersection2D( ax, ay, bx, by, cx, cy, dx, dy, abLenSq, cdLenSq, out ) {

	const abx = bx - ax;
	const aby = by - ay;
	const cdx = dx - cx;
	const cdy = dy - cy;
	const denom = abx * cdy - aby * cdx;

	// Skip parallel or nearly collinear segments; any endpoint overlap within
	// threshold is already represented by the existing segment endpoints.
	if ( denom * denom <= 1e-24 * abLenSq * cdLenSq ) {

		return false;

	}

	const acx = cx - ax;
	const acy = cy - ay;
	const s = ( acx * cdy - acy * cdx ) / denom;
	if ( s <= 0 || s >= 1 ) return false;
	const t = ( acx * aby - acy * abx ) / denom;
	if ( t <= 0 || t >= 1 ) return false;

	out[ 0 ] = cx + cdx * t;
	out[ 1 ] = cy + cdy * t;
	return true;

}

const _isectPt = [ 0, 0 ];

function paramSort( a, b ) {

	return a.param - b.param;

}

function edgesToIndices( edgeCount, coords, outputVertices, outputIndices, epsilonScale, outEdgeSet ) {

	const threshold = RELATIVE_EPSILON * epsilonScale;
	const mergeThreshold = VERTEX_MERGE_EPSILON * epsilonScale;

	for ( let i = 0; i < edgeCount; i ++ ) {

		const c = i * 4;
		const px = coords[ c ], py = coords[ c + 1 ];
		const qx = coords[ c + 2 ], qy = coords[ c + 3 ];
		const dx = qx - px, dy = qy - py;
		const ex = px + dx, ey = py + dy;
		edgeBounds[ c ] = Math.min( px, qx, ex );
		edgeBounds[ c + 1 ] = Math.max( px, qx, ex );
		edgeBounds[ c + 2 ] = Math.min( py, qy, ey );
		edgeBounds[ c + 3 ] = Math.max( py, qy, ey );

		const d = i * 3;
		_edgeDirs[ d ] = dx;
		_edgeDirs[ d + 1 ] = dy;
		_edgeDirs[ d + 2 ] = dx * dx + dy * dy;

	}

	_paramPool.clear();
	_vectorPool.clear();

	outputVertices.length = 0;
	outputIndices.length = 0;
	outEdgeSet.clear();

	// Add edge endpoints
	for ( let i = 0; i < edgeCount; i ++ ) {

		const c = i * 4;
		getIndex( coords[ c ], coords[ c + 1 ] );
		getIndex( coords[ c + 2 ], coords[ c + 3 ] );

	}

	// Find edge-edge intersection points
	for ( let i = 0; i < edgeCount; i ++ ) {

		const ci = i * 4;
		const ax = coords[ ci ], ay = coords[ ci + 1 ];
		const bx = coords[ ci + 2 ], by = coords[ ci + 3 ];
		const abLenSq = _edgeDirs[ i * 3 + 2 ];
		if ( abLenSq <= threshold ) continue;
		for ( let i1 = i + 1; i1 < edgeCount; i1 ++ ) {

			const cj = i1 * 4;
			if ( separatedEdges( edgeBounds, ci, cj, threshold ) ) continue;
			const cdLenSq = _edgeDirs[ i1 * 3 + 2 ];
			if ( cdLenSq <= threshold ) continue;
			if ( segmentIntersection2D(
				ax, ay, bx, by,
				coords[ cj ], coords[ cj + 1 ], coords[ cj + 2 ], coords[ cj + 3 ],
				abLenSq, cdLenSq,
				_isectPt,
			) ) {

				getIndex( _isectPt[ 0 ], _isectPt[ 1 ] );

			}

		}

	}

	// Build sub-segments by finding all vertices on each edge
	const vertCount = outputVertices.length;
	const edgeStride = Math.max( 16, vertCount + 1 );
	const useNumericKey = edgeStride * edgeStride < Number.MAX_SAFE_INTEGER;

	for ( let i = 0; i < edgeCount; i ++ ) {

		_paramList.length = 0;

		const c = i * 4;
		const ax = coords[ c ], ay = coords[ c + 1 ];
		const d = i * 3;
		const dx = _edgeDirs[ d ], dy = _edgeDirs[ d + 1 ], lenSq = _edgeDirs[ d + 2 ];

		for ( let v = 0; v < vertCount; v ++ ) {

			const vec = outputVertices[ v ];
			if ( separatedPoint( edgeBounds, c, vec, threshold ) ) continue;

			let param = lenSq > 0 ? ( ( vec.x - ax ) * dx + ( vec.y - ay ) * dy ) / lenSq : 0;
			if ( param < 0 ) param = 0;
			else if ( param > 1 ) param = 1;
			const rx = vec.x - ( ax + dx * param );
			const ry = vec.y - ( ay + dy * param );
			if ( rx * rx + ry * ry < threshold ) {

				const entry = _paramPool.getInstance();
				entry.param = param;
				entry.index = v;
				_paramList.push( entry );

			}

		}

		if ( _paramList.length > 2 ) {

			_paramList.sort( paramSort );

		} else if ( _paramList.length === 2 && _paramList[ 0 ].param > _paramList[ 1 ].param ) {

			const tmp = _paramList[ 0 ];
			_paramList[ 0 ] = _paramList[ 1 ];
			_paramList[ 1 ] = tmp;

		}

		for ( let a = 0, la = _paramList.length - 1; a < la; a ++ ) {

			const i0 = _paramList[ a ].index;
			const i1 = _paramList[ a + 1 ].index;

			// Skip self-loops (can arise when two endpoints merge)
			if ( i0 === i1 ) continue;

			const lo = i0 < i1 ? i0 : i1;
			const hi = i0 < i1 ? i1 : i0;
			const key = useNumericKey ? lo * edgeStride + hi : `${ lo },${ hi }`;
			if ( ! outEdgeSet.has( key ) ) {

				outEdgeSet.add( key );
				outputIndices.push( [ i0, i1 ] );

			}

		}

	}

	return { edgeStride, useNumericKey };

	function getIndex( x, y ) {

		for ( let i = 0, l = outputVertices.length; i < l; i ++ ) {

			const v2 = outputVertices[ i ];
			const dx = x - v2.x;
			if ( dx * dx >= mergeThreshold ) continue;
			const dy = y - v2.y;
			if ( dx * dx + dy * dy < mergeThreshold ) {

				return i;

			}

		}

		const vec = _vectorPool.getInstance();
		vec.set( x, y, 0 );
		outputVertices.push( vec );
		return outputVertices.length - 1;

	}

}

const _constrainedEdgeSet = new Set();

function isPointOnBaseBoundary( px, py, u1, u2, v2, distSqTol ) {

	return closestDistSqPointSeg2D( px, py, 0, 0, u1, 0 ) <= distSqTol ||
		closestDistSqPointSeg2D( px, py, u1, 0, u2, v2 ) <= distSqTol ||
		closestDistSqPointSeg2D( px, py, u2, v2, 0, 0 ) <= distSqTol;

}

function splitConvexPolygonByLine( poly, ax, ay, dx, dy, eps, outList ) {

	const n = poly.length;
	let hasPos = false;
	let hasNeg = false;
	for ( let i = 0; i < n; i ++ ) {

		const pt = poly[ i ];
		const side = dx * ( pt[ 1 ] - ay ) - dy * ( pt[ 0 ] - ax );
		if ( side > eps ) hasPos = true;
		else if ( side < - eps ) hasNeg = true;

	}

	if ( ! hasPos || ! hasNeg ) {

		outList.push( poly );
		return;

	}

	const pos = [];
	const neg = [];
	let prev = poly[ n - 1 ];
	let prevSide = dx * ( prev[ 1 ] - ay ) - dy * ( prev[ 0 ] - ax );

	for ( let i = 0; i < n; i ++ ) {

		const curr = poly[ i ];
		const currSide = dx * ( curr[ 1 ] - ay ) - dy * ( curr[ 0 ] - ax );

		if ( ( prevSide > eps && currSide < - eps ) || ( prevSide < - eps && currSide > eps ) ) {

			const t = prevSide / ( prevSide - currSide );
			const ix = prev[ 0 ] + ( curr[ 0 ] - prev[ 0 ] ) * t;
			const iy = prev[ 1 ] + ( curr[ 1 ] - prev[ 1 ] ) * t;
			const shared = [ ix, iy, null ];
			pos.push( shared );
			neg.push( shared );

		}

		if ( currSide >= - eps ) pos.push( curr );
		if ( currSide <= eps ) neg.push( curr );

		prev = curr;
		prevSide = currSide;

	}

	if ( pos.length >= 3 ) outList.push( pos );
	if ( neg.length >= 3 ) outList.push( neg );

}

export class CDTTriangleSplitter {

	constructor() {

		this.trianglePool = new Pool( () => new Triangle() );
		this.linePool = new Pool( () => new Line3() );

		this.triangles = [];
		this.triangleIndices = [];
		this.triangleRegionReps = [];
		this.constrainedEdges = [];
		this.triangleConnectivity = [];

		this.normal = new Vector3();
		this.projOrigin = new Vector3();
		this.projU = new Vector3();
		this.projV = new Vector3();
		this.baseTri = new ExtendedTriangle();
		this.baseIndices = new Array( 3 );
		this._nextVertexKey = - 1;

	}

	// initialize the class with a triangle to be split
	initialize( tri, i0 = null, i1 = null, i2 = null ) {

		this.reset();

		const { normal, baseTri, projU, projV, projOrigin, constrainedEdges, linePool, baseIndices } = this;
		tri.getNormal( normal );
		baseTri.copy( tri );
		baseTri.update();
		baseIndices[ 0 ] = i0;
		baseIndices[ 1 ] = i1;
		baseIndices[ 2 ] = i2;

		// initialize constrained edges to the triangle boundary
		constrainedEdges.length = 0;

		// inserting these edges in this order guarantee that indices a, b, c will be given the
		// indices 0, 1, 2 so we can infer base indices from them later.
		const e0 = linePool.getInstance();
		e0.start.copy( baseTri.a );
		e0.end.copy( baseTri.b );

		const e1 = linePool.getInstance();
		e1.start.copy( baseTri.b );
		e1.end.copy( baseTri.c );

		const e2 = linePool.getInstance();
		e2.start.copy( baseTri.c );
		e2.end.copy( baseTri.a );
		constrainedEdges.push( e0, e1, e2 );

		// Build 2D projection frame from base triangle
		projOrigin.copy( baseTri.a );
		projU.subVectors( baseTri.b, baseTri.a ).normalize();
		projV.crossVectors( normal, projU ).normalize();

	}

	// Add a pre-computed constraint edge to the splitter
	addConstraintEdge( edge ) {

		const { constrainedEdges, linePool } = this;
		const e = linePool.getInstance().copy( edge );
		constrainedEdges.push( e );

	}

	// Project a 3D point onto the 2D frame defined by _projOrigin / _projU / _projV
	_to2D( point, target ) {

		const { projOrigin, projU, projV } = this;
		_vec.subVectors( point, projOrigin );
		return target.set( _vec.dot( projU ), _vec.dot( projV ), 0 );

	}

	_from2D( u, v, target ) {

		const { projOrigin, projU, projV } = this;
		target.copy( projOrigin ).addScaledVector( projU, u ).addScaledVector( projV, v );
		return target;

	}

	_tryFastFewChords( edgeCount, coords, epsilonScale ) {

		const chordCount = edgeCount - 3;
		if ( chordCount === 0 ) {

			const tri = this.trianglePool.getInstance();
			tri.copy( this.baseTri );
			this.triangles.push( tri );
			this.triangleIndices.push( [ this.baseIndices[ 0 ], this.baseIndices[ 1 ], this.baseIndices[ 2 ] ] );
			return true;

		}

		if ( chordCount > 4 ) return false;

		const u1 = coords[ 2 ];
		const u2 = coords[ 6 ];
		const v2 = coords[ 7 ];
		const scale = Math.max( epsilonScale, 1e-12 );
		const boundaryDistSqTol = ( scale * 1e-7 ) * ( scale * 1e-7 );
		const minChordLenSq = boundaryDistSqTol * 4;

		for ( let i = 3; i < edgeCount; i ++ ) {

			const c = i * 4;
			const ax = coords[ c ], ay = coords[ c + 1 ];
			const bx = coords[ c + 2 ], by = coords[ c + 3 ];
			const dx = bx - ax, dy = by - ay;
			if ( dx * dx + dy * dy <= minChordLenSq ) continue;
			if (
				! isPointOnBaseBoundary( ax, ay, u1, u2, v2, boundaryDistSqTol ) ||
				! isPointOnBaseBoundary( bx, by, u1, u2, v2, boundaryDistSqTol )
			) {

				return false;

			}

		}

		let cur = _convexPolysA;
		let next = _convexPolysB;
		cur.length = 0;
		cur.push( [
			[ 0, 0, this.baseIndices[ 0 ] ],
			[ u1, 0, this.baseIndices[ 1 ] ],
			[ u2, v2, this.baseIndices[ 2 ] ],
		] );

		const lineEps = scale * 1e-11;
		for ( let i = 3; i < edgeCount; i ++ ) {

			const c = i * 4;
			const ax = coords[ c ], ay = coords[ c + 1 ];
			const bx = coords[ c + 2 ], by = coords[ c + 3 ];
			const dx = bx - ax, dy = by - ay;
			const len = Math.hypot( dx, dy );
			if ( len <= scale * 2e-7 ) continue;
			const ux = dx / len, uy = dy / len;

			next.length = 0;
			for ( let p = 0; p < cur.length; p ++ ) {

				splitConvexPolygonByLine( cur[ p ], ax, ay, ux, uy, lineEps, next );

			}

			const swap = cur;
			cur = next;
			next = swap;

		}

		const { triangles, trianglePool, triangleIndices, triangleRegionReps } = this;
		const areaEps = scale * scale * 1e-16;
		for ( let p = 0; p < cur.length; p ++ ) {

			const poly = cur[ p ];
			const m = poly.length;
			if ( m < 3 ) continue;
			const p0 = poly[ 0 ];
			if ( p0[ 2 ] === null ) p0[ 2 ] = this._nextVertexKey --;
			const firstTriIdx = triangles.length;
			let bestTriIdx = firstTriIdx;
			let bestArea = - 1;
			for ( let k = 1; k < m - 1; k ++ ) {

				const p1 = poly[ k ];
				const p2 = poly[ k + 1 ];
				const area2 = Math.abs( ( p1[ 0 ] - p0[ 0 ] ) * ( p2[ 1 ] - p0[ 1 ] ) - ( p1[ 1 ] - p0[ 1 ] ) * ( p2[ 0 ] - p0[ 0 ] ) );
				if ( area2 <= areaEps ) continue;
				if ( p1[ 2 ] === null ) p1[ 2 ] = this._nextVertexKey --;
				if ( p2[ 2 ] === null ) p2[ 2 ] = this._nextVertexKey --;

				const triIdx = triangles.length;
				if ( area2 > bestArea ) {

					bestArea = area2;
					bestTriIdx = triIdx;

				}

				const tri = trianglePool.getInstance();
				this._from2D( p0[ 0 ], p0[ 1 ], tri.a );
				this._from2D( p1[ 0 ], p1[ 1 ], tri.b );
				this._from2D( p2[ 0 ], p2[ 1 ], tri.c );
				triangles.push( tri );
				const tuple = _indexTuplePool.getInstance();
				tuple[ 0 ] = p0[ 2 ];
				tuple[ 1 ] = p1[ 2 ];
				tuple[ 2 ] = p2[ 2 ];
				triangleIndices.push( tuple );
				triangleRegionReps.push( 0 );

			}

			for ( let ti = firstTriIdx; ti < triangles.length; ti ++ ) {

				triangleRegionReps[ ti ] = bestTriIdx;

			}

		}

		cur.length = 0;
		next.length = 0;
		return true;

	}

	// Run the CDT and populate this.triangles with the result
	triangulate() {

		const { triangles, trianglePool, triangleIndices, triangleRegionReps, constrainedEdges, baseIndices, projOrigin, projU, projV } = this;

		triangles.length = 0;
		triangleIndices.length = 0;
		triangleRegionReps.length = 0;
		trianglePool.clear();
		_indexTuplePool.clear();

		const rawEdgeCount = constrainedEdges.length;
		const ox = projOrigin.x, oy = projOrigin.y, oz = projOrigin.z;
		const ux = projU.x, uy = projU.y, uz = projU.z;
		const vx = projV.x, vy = projV.y, vz = projV.z;

		// Project the 3 base triangle edges first.
		for ( let i = 0; i < 3; i ++ ) {

			const edge = constrainedEdges[ i ];
			const s = edge.start;
			const e = edge.end;
			const c = i * 4;
			const sx = s.x - ox, sy = s.y - oy, sz = s.z - oz;
			const ex = e.x - ox, ey = e.y - oy, ez = e.z - oz;
			_edgeCoords[ c ] = sx * ux + sy * uy + sz * uz;
			_edgeCoords[ c + 1 ] = sx * vx + sy * vy + sz * vz;
			_edgeCoords[ c + 2 ] = ex * ux + ey * uy + ez * uz;
			_edgeCoords[ c + 3 ] = ex * vx + ey * vy + ez * vz;

		}

		// Precompute scale factor from base triangle for epsilon scaling
		const epsilonScale = Math.max(
			Math.abs( _edgeCoords[ 0 ] ), Math.abs( _edgeCoords[ 1 ] ),
			Math.abs( _edgeCoords[ 2 ] ), Math.abs( _edgeCoords[ 3 ] ),
			Math.abs( _edgeCoords[ 6 ] ), Math.abs( _edgeCoords[ 7 ] ),
		);
		const dupTolSq = VERTEX_MERGE_EPSILON * epsilonScale;

		// Project constraint edges while filtering degenerate zero-length and exact duplicate edges
		let edgeCount = 3;
		for ( let i = 3; i < rawEdgeCount; i ++ ) {

			const edge = constrainedEdges[ i ];
			const s = edge.start;
			const e = edge.end;
			const sx = s.x - ox, sy = s.y - oy, sz = s.z - oz;
			const ex = e.x - ox, ey = e.y - oy, ez = e.z - oz;
			const ax = sx * ux + sy * uy + sz * uz;
			const ay = sx * vx + sy * vy + sz * vz;
			const bx = ex * ux + ey * uy + ez * uz;
			const by = ex * vx + ey * vy + ez * vz;

			const ddx = bx - ax, ddy = by - ay;
			if ( ddx * ddx + ddy * ddy <= dupTolSq ) continue;

			let duplicate = false;
			for ( let j = 3; j < edgeCount; j ++ ) {

				const cj = j * 4;
				const jx0 = _edgeCoords[ cj ], jy0 = _edgeCoords[ cj + 1 ];
				const jx1 = _edgeCoords[ cj + 2 ], jy1 = _edgeCoords[ cj + 3 ];
				if (
					( ( ax - jx0 ) * ( ax - jx0 ) + ( ay - jy0 ) * ( ay - jy0 ) < dupTolSq &&
						( bx - jx1 ) * ( bx - jx1 ) + ( by - jy1 ) * ( by - jy1 ) < dupTolSq ) ||
					( ( ax - jx1 ) * ( ax - jx1 ) + ( ay - jy1 ) * ( ay - jy1 ) < dupTolSq &&
						( bx - jx0 ) * ( bx - jx0 ) + ( by - jy0 ) * ( by - jy0 ) < dupTolSq )
				) {

					duplicate = true;
					break;

				}

			}

			if ( duplicate ) continue;

			const c = edgeCount * 4;
			_edgeCoords[ c ] = ax;
			_edgeCoords[ c + 1 ] = ay;
			_edgeCoords[ c + 2 ] = bx;
			_edgeCoords[ c + 3 ] = by;
			edgeCount ++;

		}

		if ( this._tryFastFewChords( edgeCount, _edgeCoords, epsilonScale ) ) {

			return;

		}

		// Use custom deduplication and edge splitting
		const vertices = [];
		const indices = [];
		edgesToIndices( edgeCount, _edgeCoords, vertices, indices, epsilonScale, _constrainedEdgeSet );

		_point2Pool.clear();
		const cdt2dPoints = new Array( vertices.length );
		for ( let i = 0, l = vertices.length; i < l; i ++ ) {

			const vert = vertices[ i ];
			const pt = _point2Pool.getInstance();
			pt[ 0 ] = vert.x;
			pt[ 1 ] = vert.y;
			cdt2dPoints[ i ] = pt;

		}

		// Keep all triangles inside the convex base triangle, including interiors of closed
		// constraint loops (e.g., a pipe punching strictly inside a single slab triangle).
		// Using `{ exterior: false }` applies odd-even winding and drops closed-loop interiors.
		const triangulation = cdt2d( cdt2dPoints, indices );
		const triCount = triangulation.length;

		// Base triangle 2D vertices: (0, 0), (u1, 0), (u2, v2)
		const u1 = _edgeCoords[ 2 ];
		const u2 = _edgeCoords[ 6 ];
		const v2 = _edgeCoords[ 7 ];
		const baseArea2 = Math.abs( u1 * v2 );
		const baseSign = u1 * v2 >= 0 ? 1 : - 1;
		const minTriArea2 = baseArea2 * 1e-12;

		// Assign unique negative integer keys to newly introduced vertices
		const keyBase = this._nextVertexKey;
		this._nextVertexKey -= vertices.length;

		for ( let ti = 0; ti < triCount; ti ++ ) {

			const indexList = triangulation[ ti ];
			const i0 = indexList[ 0 ];
			const i1 = indexList[ 1 ];
			const i2 = indexList[ 2 ];
			const p0 = cdt2dPoints[ i0 ];
			const p1 = cdt2dPoints[ i1 ];
			const p2 = cdt2dPoints[ i2 ];

			// Skip degenerate collinear slivers and any exterior sliver outside the convex base triangle.
			const triArea2 = Math.abs(
				( p1[ 0 ] - p0[ 0 ] ) * ( p2[ 1 ] - p0[ 1 ] ) -
				( p1[ 1 ] - p0[ 1 ] ) * ( p2[ 0 ] - p0[ 0 ] ),
			);
			if ( triArea2 <= minTriArea2 ) continue;

			const cx = ( p0[ 0 ] + p1[ 0 ] + p2[ 0 ] ) / 3;
			const cy = ( p0[ 1 ] + p1[ 1 ] + p2[ 1 ] ) / 3;
			const c0 = u1 * cy * baseSign;
			const c1 = ( ( u2 - u1 ) * cy - v2 * ( cx - u1 ) ) * baseSign;
			const c2 = ( - u2 * cy + v2 * cx ) * baseSign;
			if ( c0 <= 0 || c1 <= 0 || c2 <= 0 ) continue;

			const tri = trianglePool.getInstance();
			this._from2D( p0[ 0 ], p0[ 1 ], tri.a );
			this._from2D( p1[ 0 ], p1[ 1 ], tri.b );
			this._from2D( p2[ 0 ], p2[ 1 ], tri.c );
			triangles.push( tri );

			const tuple = _indexTuplePool.getInstance();
			tuple[ 0 ] = i0 < 3 ? baseIndices[ i0 ] : keyBase - i0;
			tuple[ 1 ] = i1 < 3 ? baseIndices[ i1 ] : keyBase - i1;
			tuple[ 2 ] = i2 < 3 ? baseIndices[ i2 ] : keyBase - i2;
			triangleIndices.push( tuple );

		}

	}

	reset() {

		this.trianglePool.clear();
		this.linePool.clear();
		this.triangles.length = 0;
		this.triangleIndices.length = 0;
		this.triangleRegionReps.length = 0;
		this.triangleConnectivity.length = 0;
		this.constrainedEdges.length = 0;

	}

}
