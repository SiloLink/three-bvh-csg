import { Box3, Ray, Matrix4, DoubleSide, Line3, Vector3 } from 'three';
import * as MeshBVHLib from 'three-mesh-bvh';
import { ExtendedTriangle } from 'three-mesh-bvh';
import { IntersectionMap } from '../IntersectionMap.js';
import {
	ADDITION,
	SUBTRACTION,
	REVERSE_SUBTRACTION,
	INTERSECTION,
	DIFFERENCE,
	HOLLOW_SUBTRACTION,
	HOLLOW_INTERSECTION,
} from '../constants.js';
import { getTriCount } from '../utils/geometryUtils.js';
import { isTriDegenerate } from '../utils/triangleUtils.js';
import { getCoplanarIntersectionEdges, isTriangleCoplanar } from '../utils/intersectionUtils.js';
import { Pool } from '../utils/Pool.js';

// "bvhcast" passes resolved triangle indices as of three-mesh-bvh v0.10.0, the first version with "REVISION"
// TODO: remove this once the peer dependency is bumped to three-mesh-bvh v0.10.0
const RESOLVE_INDICES = ! ( 'REVISION' in MeshBVHLib );

const _ray = new Ray();
const _matrix = new Matrix4();
const _invMatrix = new Matrix4();
const _edge = new Line3();
const _coplanarEdges = [];
const _edgePool = new Pool( () => new Line3() );
const _boxA = new Box3();
const _boxB = new Box3();
const _bBoxInA = new Box3();
const _smallTri = new ExtendedTriangle();
const _smallTriA = new ExtendedTriangle();
const _largeTriInA = new ExtendedTriangle();
const _triNormal = new Vector3();

const AABB_MARGIN = 1e-5;

export const BACK_SIDE = - 1;
export const FRONT_SIDE = 1;
export const COPLANAR_OPPOSITE = - 2;
export const COPLANAR_ALIGNED = 2;

export const INVERT_TRI = 0;
export const ADD_TRI = 1;
export const SKIP_TRI = 2;

let _debugContext = null;
export function setDebugContext( debugData ) {

	_debugContext = debugData;

}

export function getHitSideFromPoint( origin, direction, bvh ) {

	_ray.origin.copy( origin );
	_ray.direction.copy( direction );

	const hit = bvh.raycastFirst( _ray, DoubleSide );
	const hitBackSide = Boolean( hit && _ray.direction.dot( hit.face.normal ) > 0 );
	return hitBackSide ? BACK_SIDE : FRONT_SIDE;

}

export function getHitSide( tri, bvh, matrix = null ) {

	tri.getMidpoint( _ray.origin );
	tri.getNormal( _ray.direction );

	if ( matrix ) {

		_ray.origin.applyMatrix4( matrix );
		_ray.direction.transformDirection( matrix );

	}

	const hit = bvh.raycastFirst( _ray, DoubleSide );
	const hitBackSide = Boolean( hit && _ray.direction.dot( hit.face.normal ) > 0 );
	return hitBackSide ? BACK_SIDE : FRONT_SIDE;

}

function trianglesAabbOverlap( triA, triB, eps ) {

	const aa = triA.a, ab = triA.b, ac = triA.c;
	const ba = triB.a, bb = triB.b, bc = triB.c;

	const aMaxX = aa.x > ab.x ? ( aa.x > ac.x ? aa.x : ac.x ) : ( ab.x > ac.x ? ab.x : ac.x );
	const bMinX = ba.x < bb.x ? ( ba.x < bc.x ? ba.x : bc.x ) : ( bb.x < bc.x ? bb.x : bc.x );
	if ( aMaxX + eps < bMinX ) return false;
	const aMinX = aa.x < ab.x ? ( aa.x < ac.x ? aa.x : ac.x ) : ( ab.x < ac.x ? ab.x : ac.x );
	const bMaxX = ba.x > bb.x ? ( ba.x > bc.x ? ba.x : bc.x ) : ( bb.x > bc.x ? bb.x : bc.x );
	if ( bMaxX + eps < aMinX ) return false;

	const aMaxY = aa.y > ab.y ? ( aa.y > ac.y ? aa.y : ac.y ) : ( ab.y > ac.y ? ab.y : ac.y );
	const bMinY = ba.y < bb.y ? ( ba.y < bc.y ? ba.y : bc.y ) : ( bb.y < bc.y ? bb.y : bc.y );
	if ( aMaxY + eps < bMinY ) return false;
	const aMinY = aa.y < ab.y ? ( aa.y < ac.y ? aa.y : ac.y ) : ( ab.y < ac.y ? ab.y : ac.y );
	const bMaxY = ba.y > bb.y ? ( ba.y > bc.y ? ba.y : bc.y ) : ( bb.y > bc.y ? bb.y : bc.y );
	if ( bMaxY + eps < aMinY ) return false;

	const aMaxZ = aa.z > ab.z ? ( aa.z > ac.z ? aa.z : ac.z ) : ( ab.z > ac.z ? ab.z : ac.z );
	const bMinZ = ba.z < bb.z ? ( ba.z < bc.z ? ba.z : bc.z ) : ( bb.z < bc.z ? bb.z : bc.z );
	if ( aMaxZ + eps < bMinZ ) return false;
	const aMinZ = aa.z < ab.z ? ( aa.z < ac.z ? aa.z : ac.z ) : ( ab.z < ac.z ? ab.z : ac.z );
	const bMaxZ = ba.z > bb.z ? ( ba.z > bc.z ? ba.z : bc.z ) : ( bb.z > bc.z ? bb.z : bc.z );
	if ( bMaxZ + eps < aMinZ ) return false;

	return true;

}

function recordPairIfIntersecting(
	triangleA,
	triangleB,
	ia,
	ib,
	va,
	vb,
	aIntersections,
	bIntersections,
	collectEdges,
) {

	if ( ! trianglesAabbOverlap( triangleA, triangleB, AABB_MARGIN ) ) return;

	if ( ! isTriDegenerate( triangleA ) && ! isTriDegenerate( triangleB ) ) {

		// due to floating point error it's possible that we can have two overlapping, coplanar triangles
		// that are a _tiny_ fraction of a value away from each other. If we find that case then check the
		// distance between triangles and if it's small enough consider them intersecting.
		const coplanarCount = isTriangleCoplanar( triangleA, triangleB ) ? getCoplanarIntersectionEdges( triangleA, triangleB, _coplanarEdges ) : 0;
		const isCoplanarIntersection = coplanarCount > 2;
		const intersected = isCoplanarIntersection || triangleA.intersectsTriangle( triangleB, _edge, true );
		if ( intersected ) {

			aIntersections.add( va, vb, isCoplanarIntersection );
			bIntersections.add( vb, va, isCoplanarIntersection );

			// cache intersection edges in geometry A's local frame
			if ( collectEdges ) {

				if ( isCoplanarIntersection ) {

					for ( let i = 0; i < coplanarCount; i ++ ) {

						const e = _edgePool.getInstance().copy( _coplanarEdges[ i ] );
						aIntersections.addIntersectionEdge( va, e );
						bIntersections.addIntersectionEdge( vb, e );

					}

				} else {

					const ea = _edgePool.getInstance().copy( _edge );
					const eb = _edgePool.getInstance().copy( _edge );
					aIntersections.addIntersectionEdge( va, ea );
					bIntersections.addIntersectionEdge( vb, eb );

				}

			}

			if ( _debugContext ) {

				_debugContext.addEdge( _edge );
				_debugContext.addIntersectingTriangles( ia, triangleA, ib, triangleB );

			}

		}

	}

}

function collectAsymmetricSmallA( a, b, aToB, bToA, bBox, aIntersections, bIntersections, collectEdges ) {

	const aGeom = a.geometry;
	const aIndex = aGeom.index;
	const aPos = aGeom.attributes.position;
	const bBVH = b.geometry.boundsTree;
	const triCountA = getTriCount( aGeom );

	for ( let va = 0; va < triCountA; va ++ ) {

		const i3 = va * 3;
		const i0 = aIndex ? aIndex.getX( i3 ) : i3;
		const i1 = aIndex ? aIndex.getX( i3 + 1 ) : i3 + 1;
		const i2 = aIndex ? aIndex.getX( i3 + 2 ) : i3 + 2;

		_smallTriA.a.fromBufferAttribute( aPos, i0 );
		_smallTriA.b.fromBufferAttribute( aPos, i1 );
		_smallTriA.c.fromBufferAttribute( aPos, i2 );
		if ( isTriDegenerate( _smallTriA ) ) continue;

		_smallTri.a.copy( _smallTriA.a ).applyMatrix4( aToB );
		_smallTri.b.copy( _smallTriA.b ).applyMatrix4( aToB );
		_smallTri.c.copy( _smallTriA.c ).applyMatrix4( aToB );

		const tMinX = Math.min( _smallTri.a.x, _smallTri.b.x, _smallTri.c.x );
		const tMaxX = Math.max( _smallTri.a.x, _smallTri.b.x, _smallTri.c.x );
		if ( tMaxX + AABB_MARGIN < bBox.min.x || tMinX - AABB_MARGIN > bBox.max.x ) continue;
		const tMinY = Math.min( _smallTri.a.y, _smallTri.b.y, _smallTri.c.y );
		const tMaxY = Math.max( _smallTri.a.y, _smallTri.b.y, _smallTri.c.y );
		if ( tMaxY + AABB_MARGIN < bBox.min.y || tMinY - AABB_MARGIN > bBox.max.y ) continue;
		const tMinZ = Math.min( _smallTri.a.z, _smallTri.b.z, _smallTri.c.z );
		const tMaxZ = Math.max( _smallTri.a.z, _smallTri.b.z, _smallTri.c.z );
		if ( tMaxZ + AABB_MARGIN < bBox.min.z || tMinZ - AABB_MARGIN > bBox.max.z ) continue;

		_smallTri.getNormal( _triNormal );
		const hasPlane = _triNormal.lengthSq() > 0.5;
		const nx = _triNormal.x;
		const ny = _triNormal.y;
		const nz = _triNormal.z;
		const planeD = hasPlane ? _triNormal.dot( _smallTri.a ) : 0;
		const planeEps = Math.max( AABB_MARGIN, Math.max( tMaxX - tMinX, tMaxY - tMinY, tMaxZ - tMinZ ) * 1e-5 );

		_smallTriA.needsUpdate = true;

		bBVH.shapecast( {

			intersectsBounds( box ) {

				if (
					box.max.x + planeEps < tMinX || box.min.x - planeEps > tMaxX ||
					box.max.y + planeEps < tMinY || box.min.y - planeEps > tMaxY ||
					box.max.z + planeEps < tMinZ || box.min.z - planeEps > tMaxZ
				) {

					return false;

				}

				if ( hasPlane ) {

					const minDot = ( nx >= 0 ? box.min.x : box.max.x ) * nx +
						( ny >= 0 ? box.min.y : box.max.y ) * ny +
						( nz >= 0 ? box.min.z : box.max.z ) * nz;
					if ( minDot > planeD + planeEps ) return false;

					const maxDot = ( nx >= 0 ? box.max.x : box.min.x ) * nx +
						( ny >= 0 ? box.max.y : box.min.y ) * ny +
						( nz >= 0 ? box.max.z : box.min.z ) * nz;
					if ( maxDot < planeD - planeEps ) return false;

				}

				return true;

			},

			intersectsTriangle( triBInB, vb ) {

				const ba = triBInB.a, bb = triBInB.b, bc = triBInB.c;
				if (
					Math.max( ba.x, bb.x, bc.x ) + planeEps < tMinX || Math.min( ba.x, bb.x, bc.x ) - planeEps > tMaxX ||
					Math.max( ba.y, bb.y, bc.y ) + planeEps < tMinY || Math.min( ba.y, bb.y, bc.y ) - planeEps > tMaxY ||
					Math.max( ba.z, bb.z, bc.z ) + planeEps < tMinZ || Math.min( ba.z, bb.z, bc.z ) - planeEps > tMaxZ
				) {

					return false;

				}

				_largeTriInA.a.copy( ba ).applyMatrix4( bToA );
				_largeTriInA.b.copy( bb ).applyMatrix4( bToA );
				_largeTriInA.c.copy( bc ).applyMatrix4( bToA );
				_largeTriInA.needsUpdate = true;

				recordPairIfIntersecting(
					_smallTriA,
					_largeTriInA,
					va,
					vb,
					va,
					vb,
					aIntersections,
					bIntersections,
					collectEdges,
				);
				return false;

			},

		} );

	}

}

function collectAsymmetricSmallB( a, b, bToA, aBox, aIntersections, bIntersections, collectEdges ) {

	const bGeom = b.geometry;
	const bIndex = bGeom.index;
	const bPos = bGeom.attributes.position;
	const aBVH = a.geometry.boundsTree;
	const triCountB = getTriCount( bGeom );

	for ( let vb = 0; vb < triCountB; vb ++ ) {

		const i3 = vb * 3;
		const i0 = bIndex ? bIndex.getX( i3 ) : i3;
		const i1 = bIndex ? bIndex.getX( i3 + 1 ) : i3 + 1;
		const i2 = bIndex ? bIndex.getX( i3 + 2 ) : i3 + 2;

		_smallTri.a.fromBufferAttribute( bPos, i0 ).applyMatrix4( bToA );
		_smallTri.b.fromBufferAttribute( bPos, i1 ).applyMatrix4( bToA );
		_smallTri.c.fromBufferAttribute( bPos, i2 ).applyMatrix4( bToA );
		if ( isTriDegenerate( _smallTri ) ) continue;

		const tMinX = Math.min( _smallTri.a.x, _smallTri.b.x, _smallTri.c.x );
		const tMaxX = Math.max( _smallTri.a.x, _smallTri.b.x, _smallTri.c.x );
		if ( tMaxX + AABB_MARGIN < aBox.min.x || tMinX - AABB_MARGIN > aBox.max.x ) continue;
		const tMinY = Math.min( _smallTri.a.y, _smallTri.b.y, _smallTri.c.y );
		const tMaxY = Math.max( _smallTri.a.y, _smallTri.b.y, _smallTri.c.y );
		if ( tMaxY + AABB_MARGIN < aBox.min.y || tMinY - AABB_MARGIN > aBox.max.y ) continue;
		const tMinZ = Math.min( _smallTri.a.z, _smallTri.b.z, _smallTri.c.z );
		const tMaxZ = Math.max( _smallTri.a.z, _smallTri.b.z, _smallTri.c.z );
		if ( tMaxZ + AABB_MARGIN < aBox.min.z || tMinZ - AABB_MARGIN > aBox.max.z ) continue;

		_smallTri.getNormal( _triNormal );
		const hasPlane = _triNormal.lengthSq() > 0.5;
		const nx = _triNormal.x;
		const ny = _triNormal.y;
		const nz = _triNormal.z;
		const planeD = hasPlane ? _triNormal.dot( _smallTri.a ) : 0;
		const planeEps = Math.max( AABB_MARGIN, Math.max( tMaxX - tMinX, tMaxY - tMinY, tMaxZ - tMinZ ) * 1e-5 );

		_smallTri.needsUpdate = true;

		aBVH.shapecast( {

			intersectsBounds( box ) {

				if (
					box.max.x + planeEps < tMinX || box.min.x - planeEps > tMaxX ||
					box.max.y + planeEps < tMinY || box.min.y - planeEps > tMaxY ||
					box.max.z + planeEps < tMinZ || box.min.z - planeEps > tMaxZ
				) {

					return false;

				}

				if ( hasPlane ) {

					const minDot = ( nx >= 0 ? box.min.x : box.max.x ) * nx +
						( ny >= 0 ? box.min.y : box.max.y ) * ny +
						( nz >= 0 ? box.min.z : box.max.z ) * nz;
					if ( minDot > planeD + planeEps ) return false;

					const maxDot = ( nx >= 0 ? box.max.x : box.min.x ) * nx +
						( ny >= 0 ? box.max.y : box.min.y ) * ny +
						( nz >= 0 ? box.max.z : box.min.z ) * nz;
					if ( maxDot < planeD - planeEps ) return false;

				}

				return true;

			},

			intersectsTriangle( triAInA, va ) {

				recordPairIfIntersecting(
					triAInA,
					_smallTri,
					va,
					vb,
					va,
					vb,
					aIntersections,
					bIntersections,
					collectEdges,
				);
				return false;

			},

		} );

	}

}

// returns the intersected triangles and returns objects mapping triangle indices to
// the other triangles intersected
export function collectIntersectingTriangles( a, b, collectEdges = true ) {

	const aIntersections = new IntersectionMap();
	const bIntersections = new IntersectionMap();

	_edgePool.clear();

	_matrix
		.copy( a.matrixWorld )
		.invert()
		.multiply( b.matrixWorld );

	const aBox = a.geometry.boundingBox || a.geometry.boundsTree.getBoundingBox( _boxA );
	const bBox = b.geometry.boundingBox || b.geometry.boundsTree.getBoundingBox( _boxB );
	_bBoxInA.copy( bBox ).applyMatrix4( _matrix );
	_bBoxInA.expandByScalar( AABB_MARGIN );
	if ( ! aBox.intersectsBox( _bBoxInA ) ) {

		return { aIntersections, bIntersections };

	}

	const triCountA = getTriCount( a.geometry );
	const triCountB = getTriCount( b.geometry );
	if ( ! _debugContext && triCountA > 0 && triCountB > 0 ) {

		if ( triCountA <= 128 && triCountB >= triCountA * 4 ) {

			_invMatrix.copy( _matrix ).invert();
			collectAsymmetricSmallA( a, b, _invMatrix, _matrix, bBox, aIntersections, bIntersections, collectEdges );
			return { aIntersections, bIntersections };

		}

		if ( triCountB <= 128 && triCountA >= triCountB * 4 ) {

			collectAsymmetricSmallB( a, b, _matrix, aBox, aIntersections, bIntersections, collectEdges );
			return { aIntersections, bIntersections };

		}

	}

	a.geometry.boundsTree.bvhcast( b.geometry.boundsTree, _matrix, {

		intersectsTriangles( triangleA, triangleB, ia, ib ) {

			if ( ! trianglesAabbOverlap( triangleA, triangleB, AABB_MARGIN ) ) return false;

			const va = RESOLVE_INDICES ? a.geometry.boundsTree.resolveTriangleIndex( ia ) : ia;
			const vb = RESOLVE_INDICES ? b.geometry.boundsTree.resolveTriangleIndex( ib ) : ib;
			recordPairIfIntersecting(
				triangleA,
				triangleB,
				ia,
				ib,
				va,
				vb,
				aIntersections,
				bIntersections,
				collectEdges,
			);
			return false;

		}

	} );

	return { aIntersections, bIntersections };

}

// Returns the triangle to add when performing an operation
export function getOperationAction( operation, hitSide, invert = false ) {

	switch ( operation ) {

		case ADDITION:

			if ( hitSide === FRONT_SIDE || ( hitSide === COPLANAR_ALIGNED && ! invert ) ) {

				return ADD_TRI;

			}

			break;
		case SUBTRACTION:

			if ( invert ) {

				if ( hitSide === BACK_SIDE ) {

					return INVERT_TRI;

				}

			} else {

				if ( hitSide === FRONT_SIDE || hitSide === COPLANAR_OPPOSITE ) {

					return ADD_TRI;

				}

			}

			break;
		case REVERSE_SUBTRACTION:

			if ( invert ) {

				if ( hitSide === FRONT_SIDE || hitSide === COPLANAR_OPPOSITE ) {

					return ADD_TRI;

				}

			} else {

				if ( hitSide === BACK_SIDE ) {

					return INVERT_TRI;

				}

			}

			break;
		case DIFFERENCE:

			if ( hitSide === BACK_SIDE ) {

				return INVERT_TRI;

			} else if ( hitSide === FRONT_SIDE ) {

				return ADD_TRI;

			}

			break;
		case INTERSECTION:
			if ( hitSide === BACK_SIDE || ( hitSide === COPLANAR_ALIGNED && ! invert ) ) {

				return ADD_TRI;

			}

			break;

		case HOLLOW_SUBTRACTION:
			if ( ! invert && ( hitSide === FRONT_SIDE || hitSide === COPLANAR_OPPOSITE ) ) {

				return ADD_TRI;

			}

			break;
		case HOLLOW_INTERSECTION:
			if ( ! invert && ( hitSide === BACK_SIDE || hitSide === COPLANAR_ALIGNED ) ) {

				return ADD_TRI;

			}

			break;
		default:
			throw new Error( `Unrecognized CSG operation enum "${ operation }".` );

	}

	return SKIP_TRI;

}
