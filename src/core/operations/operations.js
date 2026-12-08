import { Box3, Matrix4, Matrix3, Triangle, Vector3 } from 'three';
import {
	getHitSide,
	getHitSideFromPoint,
	collectIntersectingTriangles,
	getOperationAction,
	SKIP_TRI, INVERT_TRI,
	BACK_SIDE,
	FRONT_SIDE,
	COPLANAR_ALIGNED,
	COPLANAR_OPPOSITE,
} from './operationsUtils.js';
import { getTriCount } from '../utils/geometryUtils.js';
import { HOLLOW_INTERSECTION, HOLLOW_SUBTRACTION, INTERSECTION } from '../constants.js';
import { isTriDegenerate } from '../utils/triangleUtils.js';
import { Pool } from '../utils/Pool.js';

const _matrix = new Matrix4();
const _inverseMatrix = new Matrix4();
const _builderMatrix = new Matrix4();
const _normalMatrix = new Matrix3();
const _triA = new Triangle();
const _triB = new Triangle();
const _tri = new Triangle();
const _barycoordTri = new Triangle();
const _actions = [];
const _builders = [];
const _midpoint = new Vector3();
const _rayOrigin = new Vector3();
const _normal = new Vector3();
const _normalInB = new Vector3();
const _coplanarTrianglePool = new Pool( () => new Triangle() );
const _coplanarNormal = new Vector3();
const _coplanarTriangles = [];
const _componentBounds = new Box3();
const _componentBoundsPoint = new Vector3();
const _boxA = new Box3();
const _boxB = new Box3();
const _targetBoxInA = new Box3();
const _candidateIds = [];
const _backSideSeeds = [];
const _candidateSideMap = new Map();
const _regionSideCache = new Map();
const _sampleTriangleIds = [];
const _expandedTargetBounds = new Box3();
const _compLocalBox = new Box3();
const _compBoxInTarget = new Box3();
let _traversedMarks = new Uint32Array( 0 );
let _traversedStamp = 0;

const INTERSECTION_BOUNDS_EPS = 1e-5;
const MAX_CANDIDATE_PRECLASSIFY = 16;
const LARGE_COMPONENT_SAMPLE_SIZE = 15;

function nextTraversedStamp( triCount ) {

	if ( _traversedMarks.length < triCount ) {

		_traversedMarks = new Uint32Array( Math.max( triCount, _traversedMarks.length * 2 ) );
		_traversedStamp = 0;

	}

	_traversedStamp ++;
	if ( _traversedStamp === 0xffffffff ) {

		_traversedMarks.fill( 0 );
		_traversedStamp = 1;

	}

	return _traversedStamp;

}

function getOrBuildWholeComponents( geometry, halfEdges ) {

	if ( halfEdges._wholeComponents ) return halfEdges._wholeComponents;
	halfEdges.ensureUpdated();

	const triCount = getTriCount( geometry );
	const aIndex = geometry.index;
	const aPosition = geometry.attributes.position;
	const posArray = ! aPosition.isInterleavedBufferAttribute ? aPosition.array : null;
	const idxArray = aIndex && ! aIndex.isInterleavedBufferAttribute ? aIndex.array : null;

	const visited = new Uint8Array( triCount );
	const stack = [];
	const compTris = new Int32Array( triCount );
	const compOffsetsList = [ 0 ];
	const compBoundsList = [];
	let writePtr = 0;

	for ( let id = 0; id < triCount; id ++ ) {

		if ( visited[ id ] ) continue;
		visited[ id ] = 1;
		stack.push( id );

		let minX = Infinity, minY = Infinity, minZ = Infinity;
		let maxX = - Infinity, maxY = - Infinity, maxZ = - Infinity;

		while ( stack.length > 0 ) {

			const currId = stack.pop();
			compTris[ writePtr ++ ] = currId;

			const i3 = currId * 3;
			for ( let c = 0; c < 3; c ++ ) {

				const vi = idxArray ? idxArray[ i3 + c ] : ( aIndex ? aIndex.getX( i3 + c ) : i3 + c );
				let x, y, z;
				if ( posArray ) {

					const base = vi * 3;
					x = posArray[ base ];
					y = posArray[ base + 1 ];
					z = posArray[ base + 2 ];

				} else {

					_componentBoundsPoint.fromBufferAttribute( aPosition, vi );
					x = _componentBoundsPoint.x;
					y = _componentBoundsPoint.y;
					z = _componentBoundsPoint.z;

				}

				if ( x < minX ) minX = x;
				if ( y < minY ) minY = y;
				if ( z < minZ ) minZ = z;
				if ( x > maxX ) maxX = x;
				if ( y > maxY ) maxY = y;
				if ( z > maxZ ) maxZ = z;

			}

			for ( let e = 0; e < 3; e ++ ) {

				const siblingId = halfEdges.getSiblingTriangleIndex( currId, e );
				if ( siblingId !== - 1 && ! visited[ siblingId ] ) {

					visited[ siblingId ] = 1;
					stack.push( siblingId );

				}

			}

		}

		compOffsetsList.push( writePtr );
		compBoundsList.push( minX, minY, minZ, maxX, maxY, maxZ );

	}

	const components = {
		compCount: compOffsetsList.length - 1,
		compOffsets: Int32Array.from( compOffsetsList ),
		compBounds: Float64Array.from( compBoundsList ),
		compTris,
	};
	halfEdges._wholeComponents = components;
	return components;

}

export function resolveComponentVote( { triangleIds, classifyTriangle } ) {

	let frontSideVotes = 0;
	let backSideVotes = 0;
	let remainingVotes = triangleIds.length;
	let raycastCount = 0;
	let earlyExit = false;

	for ( let index = 0, l = triangleIds.length; index < l; index ++ ) {

		remainingVotes --;
		const triangleSide = classifyTriangle( triangleIds[ index ] );
		if ( triangleSide !== null && triangleSide !== undefined ) {

			raycastCount ++;
			if ( triangleSide === BACK_SIDE ) {

				backSideVotes ++;

			} else {

				frontSideVotes ++;

			}

		}

		// BACK_SIDE requires a strict majority. FRONT_SIDE wins ties, so it may
		// stop as soon as the remaining votes cannot make BACK_SIDE win.
		if ( backSideVotes > frontSideVotes + remainingVotes ||
			frontSideVotes >= backSideVotes + remainingVotes ) {

			earlyExit = index < l - 1;
			break;

		}

	}

	return {
		hitSide: backSideVotes > frontSideVotes ? BACK_SIDE : FRONT_SIDE,
		frontSideVotes,
		backSideVotes,
		raycastCount,
		earlyExit,
	};

}

export function resolveComponentSide( {
	triangleIds,
	index,
	position,
	matrix,
	targetBounds,
	classifyTriangle,
} ) {

	_componentBounds.makeEmpty();
	for ( let componentIndex = 0, l = triangleIds.length; componentIndex < l; componentIndex ++ ) {

		const triangleId = triangleIds[ componentIndex ];
		const i3 = 3 * triangleId;
		for ( let corner = 0; corner < 3; corner ++ ) {

			const vertexIndex = index ? index.getX( i3 + corner ) : i3 + corner;
			_componentBoundsPoint
				.fromBufferAttribute( position, vertexIndex )
				.applyMatrix4( matrix );
			_componentBounds.expandByPoint( _componentBoundsPoint );

		}

	}

	if ( ! _componentBounds.intersectsBox( targetBounds ) ) {

		return {
			hitSide: FRONT_SIDE,
			frontSideVotes: 0,
			backSideVotes: 0,
			raycastCount: 0,
			earlyExit: false,
			boundsRejected: true,
		};

	}

	return {
		...resolveComponentVote( { triangleIds, classifyTriangle } ),
		boundsRejected: false,
	};

}

// runs the given operation against a and b using the splitter and appending data to the
// geometry builder.
export function performOperation(
	a,
	b,
	operations,
	splitter,
	builders,
	options = {},
) {

	const { useGroups = true } = options;
	const resultGroups = [];
	let resultMaterials = null;

	const allIntersectionOnly = operations.every(
		op => op === INTERSECTION || op === HOLLOW_INTERSECTION,
	);

	if ( allIntersectionOnly ) {

		const aBox = a.geometry.boundingBox || a.geometry.boundsTree.getBoundingBox( _boxA );
		const bBox = b.geometry.boundingBox || b.geometry.boundsTree.getBoundingBox( _boxB );
		_matrix
			.copy( a.matrixWorld )
			.invert()
			.multiply( b.matrixWorld );
		_targetBoxInA.copy( bBox ).applyMatrix4( _matrix ).expandByScalar( INTERSECTION_BOUNDS_EPS );
		if ( ! aBox.intersectsBox( _targetBoxInA ) ) {

			return {
				groups: resultGroups,
				materials: resultMaterials,
			};

		}

	}

	const collectEdges = Boolean( splitter.addConstraintEdge );
	const { aIntersections, bIntersections } = collectIntersectingTriangles( a, b, collectEdges );

	let groupOffset;
	groupOffset = useGroups ? 0 : - 1;
	const aSplitTriangleIds = performSplitTriangleOperations( a, b, aIntersections, operations, false, splitter, builders, groupOffset, allIntersectionOnly );
	performWholeTriangleOperations( a, b, aSplitTriangleIds, operations, false, builders, groupOffset, allIntersectionOnly );

	// find whether the set of operations contains a non-hollow operations. If it does then we need
	// to perform the second set of triangle additions
	const nonHollow = operations
		.findIndex( op => op !== HOLLOW_INTERSECTION && op !== HOLLOW_SUBTRACTION ) !== - 1;

	if ( nonHollow ) {

		// clear the index map so for the new geometry being used
		builders.forEach( builder => builder.clearIndexMap() );

		groupOffset = useGroups ? a.geometry.groups.length || 1 : - 1;
		const bSplitTriangleIds = performSplitTriangleOperations( b, a, bIntersections, operations, true, splitter, builders, groupOffset, allIntersectionOnly );
		performWholeTriangleOperations( b, a, bSplitTriangleIds, operations, true, builders, groupOffset, allIntersectionOnly );

	}

	// clear the shared info
	builders.forEach( builder => builder.clearIndexMap() );
	_actions.length = 0;

	return {
		groups: resultGroups,
		materials: resultMaterials
	};

}

// perform triangle splitting and CSG operations on the set of split triangles
function performSplitTriangleOperations(
	a,
	b,
	intersectionMap,
	operations,
	invert,
	splitter,
	builders,
	groupOffset = 0,
	allIntersectionOnly = false,
) {

	// transform from a frame -> b frame. When "invert" is true the "b" is the first argument (brush A).
	_matrix
		.copy( b.matrixWorld )
		.invert()
		.multiply( a.matrixWorld );

	_inverseMatrix
		.copy( _matrix )
		.invert();

	// A reflection reverses the winding of the triangle transformed into the common frame.
	const relativeOrientation = _matrix.determinant() < 0 ? - 1 : 1;

	// matrix for geometry construction to transform vertices in the brush A's frame
	if ( invert ) {

		_builderMatrix.copy( _matrix );

	} else {

		_builderMatrix.identity();

	}

	const invertedGeometry = _builderMatrix.determinant() < 0;
	_normalMatrix
		.getNormalMatrix( _builderMatrix )
		.multiplyScalar( invertedGeometry ? - 1 : 1 );

	const groupIndices = a.geometry.groupIndices;
	const aIndex = a.geometry.index;
	const aPosition = a.geometry.attributes.position;

	const bBVH = b.geometry.boundsTree;
	const bIndex = b.geometry.index;
	const bPosition = b.geometry.attributes.position;
	const splitIds = intersectionMap.ids;
	const effectiveSplitIds = new Set();

	// iterate over all split triangle indices
	for ( let i = 0, l = splitIds.length; i < l; i ++ ) {

		const ia = splitIds[ i ];
		const groupIndex = groupOffset === - 1 ? 0 : groupIndices[ ia ] + groupOffset;

		// get the triangle in the common frame (brush A's local)
		const ia3 = 3 * ia;
		let ia0 = ia3 + 0;
		let ia1 = ia3 + 1;
		let ia2 = ia3 + 2;
		if ( aIndex ) {

			ia0 = aIndex.getX( ia0 );
			ia1 = aIndex.getX( ia1 );
			ia2 = aIndex.getX( ia2 );

		}

		_triA.a.fromBufferAttribute( aPosition, ia0 );
		_triA.b.fromBufferAttribute( aPosition, ia1 );
		_triA.c.fromBufferAttribute( aPosition, ia2 );
		if ( invert ) {

			_triA.a.applyMatrix4( _matrix );
			_triA.b.applyMatrix4( _matrix );
			_triA.c.applyMatrix4( _matrix );

		}

		// initialize the splitter with the triangle from geometry A
		splitter.reset();
		splitter.initialize( _triA, ia0, ia1, ia2 );

		// add coplanar triangles from B to the splitter for later classification
		_coplanarTriangles.length = 0;
		_coplanarTrianglePool.clear();
		_triA.getNormal( _normal );

		const coplanarIndices = intersectionMap.coplanarSet.get( ia );
		if ( coplanarIndices ) {

			for ( const index of coplanarIndices ) {

				const ib3 = 3 * index;
				let ib0 = ib3 + 0;
				let ib1 = ib3 + 1;
				let ib2 = ib3 + 2;

				if ( bIndex ) {

					ib0 = bIndex.getX( ib0 );
					ib1 = bIndex.getX( ib1 );
					ib2 = bIndex.getX( ib2 );

				}

				const inst = _coplanarTrianglePool.getInstance();
				inst.a.fromBufferAttribute( bPosition, ib0 );
				inst.b.fromBufferAttribute( bPosition, ib1 );
				inst.c.fromBufferAttribute( bPosition, ib2 );

				// transform into the common frame when needed
				if ( ! invert ) {

					inst.a.applyMatrix4( _inverseMatrix );
					inst.b.applyMatrix4( _inverseMatrix );
					inst.c.applyMatrix4( _inverseMatrix );

				}

				_coplanarTriangles.push( inst );

			}

		}

		// split the triangle using cached edges from the bvhcast phase
		if ( splitter.addConstraintEdge ) {

			// edges are already in the common frame (brush A's local) — no transform needed
			const edges = intersectionMap.getIntersectionEdges( ia );
			if ( edges ) {

				for ( const edge of edges ) {

					splitter.addConstraintEdge( edge );

				}

			}

			splitter.triangulate();

		} else {

			// split the triangle with the intersecting triangles from B
			const intersectionSet = intersectionMap.intersectionSet;
			const intersectingIndices = intersectionSet.get( ia );
			for ( let ib = 0, l = intersectingIndices.length; ib < l; ib ++ ) {

				const index = intersectingIndices[ ib ];
				const isCoplanar = coplanarIndices && coplanarIndices.has( index );
				const ib3 = 3 * index;
				let ib0 = ib3 + 0;
				let ib1 = ib3 + 1;
				let ib2 = ib3 + 2;

				if ( bIndex ) {

					ib0 = bIndex.getX( ib0 );
					ib1 = bIndex.getX( ib1 );
					ib2 = bIndex.getX( ib2 );

				}

				_triB.a.fromBufferAttribute( bPosition, ib0 );
				_triB.b.fromBufferAttribute( bPosition, ib1 );
				_triB.c.fromBufferAttribute( bPosition, ib2 );

				// transform splitting tris into the common frame when needed
				if ( ! invert ) {

					_triB.a.applyMatrix4( _inverseMatrix );
					_triB.b.applyMatrix4( _inverseMatrix );
					_triB.c.applyMatrix4( _inverseMatrix );

				}

				splitter.splitByTriangle( _triB, isCoplanar );

			}

		}


		const { triangles, triangleIndices = [], triangleRegionReps } = splitter;

		effectiveSplitIds.add( ia );

		const bBox = b.geometry.boundingBox || bBVH.getBoundingBox( _boxB );
		const bMinX = bBox.min.x - INTERSECTION_BOUNDS_EPS;
		const bMinY = bBox.min.y - INTERSECTION_BOUNDS_EPS;
		const bMinZ = bBox.min.z - INTERSECTION_BOUNDS_EPS;
		const bMaxX = bBox.max.x + INTERSECTION_BOUNDS_EPS;
		const bMaxY = bBox.max.y + INTERSECTION_BOUNDS_EPS;
		const bMaxZ = bBox.max.z + INTERSECTION_BOUNDS_EPS;

		_normalInB.copy( _normal );
		if ( ! invert ) {

			_normalInB.transformDirection( _matrix );

		}

		let interpolatedInitialized = false;
		const useRegionCache = Boolean( triangleRegionReps && triangleRegionReps.length === triangles.length && _coplanarTriangles.length === 0 );
		if ( useRegionCache ) _regionSideCache.clear();

		// for all triangles in the split result
		for ( let ib = 0, l = triangles.length; ib < l; ib ++ ) {

			const clippedTri = triangles[ ib ];
			let hitSide = null;

			if ( useRegionCache ) {

				const repIdx = triangleRegionReps[ ib ];
				const cachedSide = _regionSideCache.get( repIdx );
				if ( cachedSide !== undefined ) {

					hitSide = cachedSide;

				} else {

					const repTri = triangles[ repIdx ];
					repTri.getMidpoint( _rayOrigin );
					if ( ! invert ) {

						_rayOrigin.applyMatrix4( _matrix );

					}

					if ( allIntersectionOnly && (
						_rayOrigin.x < bMinX || _rayOrigin.x > bMaxX ||
						_rayOrigin.y < bMinY || _rayOrigin.y > bMaxY ||
						_rayOrigin.z < bMinZ || _rayOrigin.z > bMaxZ
					) ) {

						hitSide = FRONT_SIDE;

					} else {

						hitSide = getHitSideFromPoint( _rayOrigin, _normalInB, bBVH );

					}

					_regionSideCache.set( repIdx, hitSide );

				}

			} else {

				// check against the set of coplanar triangles to see if we can easily determine what to do
				clippedTri.getMidpoint( _midpoint );
				const cpl = _coplanarTriangles.length;
				for ( let cp = 0; cp < cpl; cp ++ ) {

					const cpt = _coplanarTriangles[ cp ];
					if ( cpt.containsPoint( _midpoint ) ) {

						cpt.getNormal( _coplanarNormal );
						hitSide = _normal.dot( _coplanarNormal ) * relativeOrientation > 0 ? COPLANAR_ALIGNED : COPLANAR_OPPOSITE;
						break;

					}

				}

				// if the clipped triangle is not coplanar then fall back to raycasting
				if ( hitSide === null ) {

					_rayOrigin.copy( _midpoint );
					if ( ! invert ) {

						_rayOrigin.applyMatrix4( _matrix );

					}

					if ( allIntersectionOnly && (
						_rayOrigin.x < bMinX || _rayOrigin.x > bMaxX ||
						_rayOrigin.y < bMinY || _rayOrigin.y > bMaxY ||
						_rayOrigin.z < bMinZ || _rayOrigin.z > bMaxZ
					) ) {

						hitSide = FRONT_SIDE;

					} else {

						hitSide = getHitSideFromPoint( _rayOrigin, _normalInB, bBVH );

					}

				}

			}

			_actions.length = 0;
			_builders.length = 0;

			// determine action to take for each builder
			for ( let o = 0, lo = operations.length; o < lo; o ++ ) {

				const op = getOperationAction( operations[ o ], hitSide, invert );
				if ( op !== SKIP_TRI ) {

					_actions.push( op );
					_builders.push( builders[ o ] );

				}

			}

			if ( _builders.length !== 0 ) {

				// get the triangle indices
				const indices = triangleIndices[ ib ];
				let t0 = null, t1 = null, t2 = null;
				if ( indices ) {

					t0 = indices[ 0 ];
					t1 = indices[ 1 ];
					t2 = indices[ 2 ];

				}

				let baryComputed = false;

				// append the triangle to all builders
				for ( let k = 0, lk = _builders.length; k < lk; k ++ ) {

					const builder = _builders[ k ];
					const action = _actions[ k ];
					const invertTri = action === INVERT_TRI;
					const invertWinding = invertedGeometry !== invertTri;

					if ( builder.isPositionOnly ) {

						builder.appendPositionTriangle(
							groupIndex,
							clippedTri.a,
							clippedTri.b,
							clippedTri.c,
							t0,
							t1,
							t2,
							invertWinding,
						);
						continue;

					}

					if ( ! interpolatedInitialized ) {

						for ( let bi = 0, bl = builders.length; bi < bl; bi ++ ) {

							if ( ! builders[ bi ].isPositionOnly ) {

								builders[ bi ].initInterpolatedAttributeData( a.geometry, _builderMatrix, _normalMatrix, ia0, ia1, ia2 );

							}

						}

						interpolatedInitialized = true;

					}

					if ( builder.isPositionAndNormal && builder._flatNormal ) {

						builder.appendFlatNormalTriangle(
							groupIndex,
							clippedTri.a,
							clippedTri.b,
							clippedTri.c,
							t0,
							t1,
							t2,
							invertWinding,
						);
						continue;

					}

					if ( ! baryComputed ) {

						_triA.getBarycoord( clippedTri.a, _barycoordTri.a );
						_triA.getBarycoord( clippedTri.b, _barycoordTri.b );
						_triA.getBarycoord( clippedTri.c, _barycoordTri.c );
						baryComputed = true;

					}

					builder.appendInterpolatedAttributeData( groupIndex, _barycoordTri.a, t0, invertWinding );
					if ( invertWinding ) {

						builder.appendInterpolatedAttributeData( groupIndex, _barycoordTri.c, t2, invertWinding );
						builder.appendInterpolatedAttributeData( groupIndex, _barycoordTri.b, t1, invertWinding );

					} else {

						builder.appendInterpolatedAttributeData( groupIndex, _barycoordTri.b, t1, invertWinding );
						builder.appendInterpolatedAttributeData( groupIndex, _barycoordTri.c, t2, invertWinding );

					}

				}

			}

		}

	}

	return effectiveSplitIds;

}

// perform CSG operations on the set of whole triangles using a half edge structure
// at the moment this isn't always faster due to overhead of building the half edge structure
// and degraded connectivity due to split triangles.
function performWholeTriangleOperations(
	a,
	b,
	splitTriangleIds,
	operations,
	invert,
	builders,
	groupOffset = 0,
	allIntersectionOnly = false,
) {

	// _matrix transforms from a's local frame into the common frame (brush A's local)
	_matrix
		.copy( b.matrixWorld )
		.invert()
		.multiply( a.matrixWorld );

	if ( invert ) {

		_builderMatrix.copy( _matrix );

	} else {

		_builderMatrix.identity();

	}

	const invertedGeometry = _builderMatrix.determinant() < 0;
	_normalMatrix
		.getNormalMatrix( _builderMatrix )
		.multiplyScalar( invertedGeometry ? - 1 : 1 );

	const bBVH = b.geometry.boundsTree;
	const groupIndices = a.geometry.groupIndices;
	const aIndex = a.geometry.index;
	const aAttributes = a.geometry.attributes;
	const aPosition = aAttributes.position;

	const triCount = getTriCount( a.geometry );
	let seedIds = null;
	let useCachedCandidateSides = false;

	function classifyTriangleRaw( triangleId ) {

		const i3 = 3 * triangleId;
		let i0 = i3 + 0;
		let i1 = i3 + 1;
		let i2 = i3 + 2;
		if ( aIndex ) {

			i0 = aIndex.getX( i0 );
			i1 = aIndex.getX( i1 );
			i2 = aIndex.getX( i2 );

		}

		_tri.a.fromBufferAttribute( aPosition, i0 );
		_tri.b.fromBufferAttribute( aPosition, i1 );
		_tri.c.fromBufferAttribute( aPosition, i2 );
		if ( isTriDegenerate( _tri ) ) {

			return null;

		}

		if ( invert ) {

			_tri.a.applyMatrix4( _matrix );
			_tri.b.applyMatrix4( _matrix );
			_tri.c.applyMatrix4( _matrix );

		}

		// When !invert, transform the ray into brush B's BVH frame.
		return getHitSide( _tri, bBVH, invert ? null : _matrix );

	}

	const targetBounds = b.geometry.boundingBox || bBVH.getBoundingBox( _boxB );
	if ( allIntersectionOnly ) {

		_expandedTargetBounds.copy( targetBounds ).expandByScalar( INTERSECTION_BOUNDS_EPS );

		const aBox = a.geometry.boundingBox || a.geometry.boundsTree.getBoundingBox( _boxA );
		_compBoxInTarget.copy( aBox ).applyMatrix4( _matrix );
		if ( ! _compBoxInTarget.intersectsBox( _expandedTargetBounds ) ) {

			return;

		}

		function evaluateWholeComponents( components ) {

			const { compCount, compOffsets, compBounds, compTris } = components;
			const componentTriangleIds = [];
			const posArray = ! aPosition.isInterleavedBufferAttribute ? aPosition.array : null;
			const idxArray = aIndex && ! aIndex.isInterleavedBufferAttribute ? aIndex.array : null;
			const me = _matrix.elements;
			const isAxisAlignedAffine =
				me[ 1 ] === 0 && me[ 2 ] === 0 && me[ 3 ] === 0 &&
				me[ 4 ] === 0 && me[ 6 ] === 0 && me[ 7 ] === 0 &&
				me[ 8 ] === 0 && me[ 9 ] === 0 && me[ 11 ] === 0 &&
				me[ 15 ] === 1;
			const tMinX = _expandedTargetBounds.min.x;
			const tMinY = _expandedTargetBounds.min.y;
			const tMinZ = _expandedTargetBounds.min.z;
			const tMaxX = _expandedTargetBounds.max.x;
			const tMaxY = _expandedTargetBounds.max.y;
			const tMaxZ = _expandedTargetBounds.max.z;

			for ( let c = 0; c < compCount; c ++ ) {

				const b6 = c * 6;
				_compLocalBox.min.set( compBounds[ b6 ], compBounds[ b6 + 1 ], compBounds[ b6 + 2 ] );
				_compLocalBox.max.set( compBounds[ b6 + 3 ], compBounds[ b6 + 4 ], compBounds[ b6 + 5 ] );
				_compBoxInTarget.copy( _compLocalBox ).applyMatrix4( _matrix );

				if ( ! _expandedTargetBounds.intersectsBox( _compBoxInTarget ) ) {

					continue;

				}

				const start = compOffsets[ c ];
				const end = compOffsets[ c + 1 ];

				if ( ! _expandedTargetBounds.containsBox( _compBoxInTarget ) ) {

					if ( isAxisAlignedAffine ) {

						continue;

					}

					// Under rotation or shear, the transformed AABB corners can protrude
					// outside targetBounds even when every actual vertex lies inside.
					let extendsOutside = false;
					for ( let idx = start; idx < end; idx ++ ) {

						const i3 = compTris[ idx ] * 3;
						for ( let corner = 0; corner < 3; corner ++ ) {

							const vi = idxArray ? idxArray[ i3 + corner ] : ( aIndex ? aIndex.getX( i3 + corner ) : i3 + corner );
							let tx, ty, tz;
							if ( posArray ) {

								const base = vi * 3;
								const x = posArray[ base ];
								const y = posArray[ base + 1 ];
								const z = posArray[ base + 2 ];
								const w = 1 / ( me[ 3 ] * x + me[ 7 ] * y + me[ 11 ] * z + me[ 15 ] );
								tx = ( me[ 0 ] * x + me[ 4 ] * y + me[ 8 ] * z + me[ 12 ] ) * w;
								ty = ( me[ 1 ] * x + me[ 5 ] * y + me[ 9 ] * z + me[ 13 ] ) * w;
								tz = ( me[ 2 ] * x + me[ 6 ] * y + me[ 10 ] * z + me[ 14 ] ) * w;

							} else {

								_componentBoundsPoint.fromBufferAttribute( aPosition, vi ).applyMatrix4( _matrix );
								tx = _componentBoundsPoint.x;
								ty = _componentBoundsPoint.y;
								tz = _componentBoundsPoint.z;

							}

							if (
								tx < tMinX || tx > tMaxX ||
								ty < tMinY || ty > tMaxY ||
								tz < tMinZ || tz > tMaxZ
							) {

								extendsOutside = true;
								break;

							}

						}

						if ( extendsOutside ) break;

					}

					if ( extendsOutside ) {

						continue;

					}

				}

				const compLen = end - start;

				let hitSide;
				if ( compLen > LARGE_COMPONENT_SAMPLE_SIZE ) {

					_sampleTriangleIds.length = 0;
					for ( let s = 0; s < LARGE_COMPONENT_SAMPLE_SIZE; s ++ ) {

						const idx = start + Math.floor( ( s * ( compLen - 1 ) ) / ( LARGE_COMPONENT_SAMPLE_SIZE - 1 ) );
						_sampleTriangleIds.push( compTris[ idx ] );

					}

					hitSide = resolveComponentVote( {
						triangleIds: _sampleTriangleIds,
						classifyTriangle: classifyTriangleRaw,
					} ).hitSide;

				} else {

					componentTriangleIds.length = compLen;
					for ( let k = 0; k < compLen; k ++ ) componentTriangleIds[ k ] = compTris[ start + k ];
					hitSide = resolveComponentVote( {
						triangleIds: componentTriangleIds,
						classifyTriangle: classifyTriangleRaw,
					} ).hitSide;

				}

				_actions.length = 0;
				_builders.length = 0;
				for ( let o = 0, lo = operations.length; o < lo; o ++ ) {

					const op = getOperationAction( operations[ o ], hitSide, invert );
					if ( op !== SKIP_TRI ) {

						_actions.push( op );
						_builders.push( builders[ o ] );

					}

				}

				if ( _builders.length !== 0 ) {

					for ( let idx = start; idx < end; idx ++ ) {

						const currId = compTris[ idx ];
						const i3 = 3 * currId;
						let i0 = i3 + 0;
						let i1 = i3 + 1;
						let i2 = i3 + 2;
						if ( aIndex ) {

							i0 = aIndex.getX( i0 );
							i1 = aIndex.getX( i1 );
							i2 = aIndex.getX( i2 );

						}

						const groupIndex = groupOffset === - 1 ? 0 : groupIndices[ currId ] + groupOffset;

						_tri.a.fromBufferAttribute( aPosition, i0 );
						_tri.b.fromBufferAttribute( aPosition, i1 );
						_tri.c.fromBufferAttribute( aPosition, i2 );
						if ( ! isTriDegenerate( _tri ) ) {

							for ( let k = 0, lk = _builders.length; k < lk; k ++ ) {

								const builder = _builders[ k ];
								const action = _actions[ k ];
								const invertTri = action === INVERT_TRI;
								const invertWinding = invertTri !== invertedGeometry;
								builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i0, invertWinding );

								if ( invertWinding ) {

									builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i2, invertWinding );
									builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i1, invertWinding );

								} else {

									builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i1, invertWinding );
									builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i2, invertWinding );

								}

							}

						}

					}

				}

			}

		}

		// If static whole components are already cached and A has no split triangles,
		// test component AABBs in O(1) without running BVH shapecast.
		if ( splitTriangleIds.size === 0 && a.geometry.halfEdges._wholeComponents ) {

			evaluateWholeComponents( a.geometry.halfEdges._wholeComponents );
			return;

		}

		_inverseMatrix.copy( _matrix ).invert();
		_targetBoxInA.copy( targetBounds ).applyMatrix4( _inverseMatrix ).expandByScalar( INTERSECTION_BOUNDS_EPS );

		const aBVH = a.geometry.boundsTree;
		const minX = _targetBoxInA.min.x;
		const minY = _targetBoxInA.min.y;
		const minZ = _targetBoxInA.min.z;
		const maxX = _targetBoxInA.max.x;
		const maxY = _targetBoxInA.max.y;
		const maxZ = _targetBoxInA.max.z;

		_candidateIds.length = 0;
		aBVH.shapecast( {

			intersectsBounds( box ) {

				return box.intersectsBox( _targetBoxInA );

			},

			intersectsTriangle( tri, resolved ) {

				if ( splitTriangleIds.has( resolved ) ) return false;

				// An unsplit triangle contained inside closed solid B must have all three
				// vertices inside B's bounding box in A's local frame.
				const ta = tri.a, tb = tri.b, tc = tri.c;
				if (
					ta.x < minX || ta.x > maxX || ta.y < minY || ta.y > maxY || ta.z < minZ || ta.z > maxZ ||
					tb.x < minX || tb.x > maxX || tb.y < minY || tb.y > maxY || tb.z < minZ || tb.z > maxZ ||
					tc.x < minX || tc.x > maxX || tc.y < minY || tc.y > maxY || tc.z < minZ || tc.z > maxZ
				) {

					return false;

				}

				_candidateIds.push( resolved );
				return false;

			},

		} );

		if ( _candidateIds.length === 0 ) {

			return;

		}

		// When mesh A has zero split triangles and many candidate triangles lie inside B's box,
		// build & cache whole components once so repeated pairs against A skip BFS/shapecast.
		if ( splitTriangleIds.size === 0 && _candidateIds.length > MAX_CANDIDATE_PRECLASSIFY ) {

			evaluateWholeComponents( getOrBuildWholeComponents( a.geometry, a.geometry.halfEdges ) );
			return;

		}

		if ( _candidateIds.length <= MAX_CANDIDATE_PRECLASSIFY ) {

			// Small candidate count: pre-classify before touching HalfEdgeMap so disjoint or
			// grazing overlaps never build half-edges at all.
			const bMinX = targetBounds.min.x - INTERSECTION_BOUNDS_EPS;
			const bMinY = targetBounds.min.y - INTERSECTION_BOUNDS_EPS;
			const bMinZ = targetBounds.min.z - INTERSECTION_BOUNDS_EPS;
			const bMaxX = targetBounds.max.x + INTERSECTION_BOUNDS_EPS;
			const bMaxY = targetBounds.max.y + INTERSECTION_BOUNDS_EPS;
			const bMaxZ = targetBounds.max.z + INTERSECTION_BOUNDS_EPS;

			_backSideSeeds.length = 0;
			_candidateSideMap.clear();
			for ( let i = 0, l = _candidateIds.length; i < l; i ++ ) {

				const cid = _candidateIds[ i ];
				const i3 = 3 * cid;
				const i0 = aIndex ? aIndex.getX( i3 ) : i3;
				const i1 = aIndex ? aIndex.getX( i3 + 1 ) : i3 + 1;
				const i2 = aIndex ? aIndex.getX( i3 + 2 ) : i3 + 2;

				_tri.a.fromBufferAttribute( aPosition, i0 );
				_tri.b.fromBufferAttribute( aPosition, i1 );
				_tri.c.fromBufferAttribute( aPosition, i2 );
				if ( isTriDegenerate( _tri ) ) {

					_candidateSideMap.set( cid, null );
					continue;

				}

				_tri.getMidpoint( _rayOrigin ).applyMatrix4( _matrix );
				if (
					_rayOrigin.x < bMinX || _rayOrigin.x > bMaxX ||
					_rayOrigin.y < bMinY || _rayOrigin.y > bMaxY ||
					_rayOrigin.z < bMinZ || _rayOrigin.z > bMaxZ
				) {

					_candidateSideMap.set( cid, FRONT_SIDE );
					continue;

				}

				_tri.getNormal( _normalInB ).transformDirection( _matrix );
				const side = getHitSideFromPoint( _rayOrigin, _normalInB, bBVH );
				_candidateSideMap.set( cid, side );
				if ( side === BACK_SIDE ) {

					_backSideSeeds.push( cid );

				}

			}

			if ( _backSideSeeds.length === 0 ) {

				_candidateSideMap.clear();
				return;

			}

			seedIds = _backSideSeeds;
			useCachedCandidateSides = true;

		} else {

			seedIds = _candidateIds;

		}

	}

	const stack = [];
	const componentTriangleIds = [];
	const halfEdges = a.geometry.halfEdges;
	halfEdges.ensureUpdated();

	function classifyTriangle( triangleId ) {

		if ( useCachedCandidateSides ) {

			const cached = _candidateSideMap.get( triangleId );
			if ( cached !== undefined ) return cached;
			// Any triangle not in _candidateSideMap has an AABB disjoint from _targetBoxInA.
			return FRONT_SIDE;

		}

		return classifyTriangleRaw( triangleId );

	}

	// iterate over every whole triangle, skipping those that are clipped
	const stamp = nextTraversedStamp( triCount );
	let traversedCount = 0;
	for ( const sid of splitTriangleIds ) {

		_traversedMarks[ sid ] = stamp;
		traversedCount ++;

	}

	const loopLength = seedIds ? seedIds.length : triCount;
	for ( let iter = 0; iter < loopLength; iter ++ ) {

		// if we've iterated over every triangle then stop
		if ( traversedCount === triCount ) {

			break;

		}

		const id = seedIds ? seedIds[ iter ] : iter;

		// skip this triangle if we've already traversed it
		if ( _traversedMarks[ id ] === stamp ) {

			continue;

		}

		// Collect the complete unsplit half-edge component before classifying it.
		// Split triangles remain traversal boundaries because they are already marked.
		_traversedMarks[ id ] = stamp;
		traversedCount ++;
		stack.push( id );
		componentTriangleIds.length = 0;
		let extendsOutsideTargetBounds = false;
		const tMinX = _expandedTargetBounds.min.x;
		const tMinY = _expandedTargetBounds.min.y;
		const tMinZ = _expandedTargetBounds.min.z;
		const tMaxX = _expandedTargetBounds.max.x;
		const tMaxY = _expandedTargetBounds.max.y;
		const tMaxZ = _expandedTargetBounds.max.z;

		while ( stack.length > 0 ) {

			const currId = stack.pop();
			componentTriangleIds.push( currId );

			if ( allIntersectionOnly && ! extendsOutsideTargetBounds ) {

				const i3 = 3 * currId;
				for ( let corner = 0; corner < 3; corner ++ ) {

					const vi = aIndex ? aIndex.getX( i3 + corner ) : i3 + corner;
					_componentBoundsPoint.fromBufferAttribute( aPosition, vi ).applyMatrix4( _matrix );
					if (
						_componentBoundsPoint.x < tMinX || _componentBoundsPoint.x > tMaxX ||
						_componentBoundsPoint.y < tMinY || _componentBoundsPoint.y > tMaxY ||
						_componentBoundsPoint.z < tMinZ || _componentBoundsPoint.z > tMaxZ
					) {

						extendsOutsideTargetBounds = true;
						break;

					}

				}

			}

			for ( let i = 0; i < 3; i ++ ) {

				const siblingId = halfEdges.getSiblingTriangleIndex( currId, i );
				if ( siblingId !== - 1 && _traversedMarks[ siblingId ] !== stamp ) {

					stack.push( siblingId );
					_traversedMarks[ siblingId ] = stamp;
					traversedCount ++;

				}

			}

		}

		let hitSide;
		if ( allIntersectionOnly && extendsOutsideTargetBounds ) {

			// An unsplit component extending strictly outside targetBounds cannot lie inside closed solid B.
			hitSide = FRONT_SIDE;

		} else if ( allIntersectionOnly && componentTriangleIds.length > LARGE_COMPONENT_SAMPLE_SIZE ) {

			// For large components contained within targetBounds, vote over an evenly-spaced
			// deterministic sample to avoid O(N) raycasts on high-poly meshes.
			_sampleTriangleIds.length = 0;
			const compLen = componentTriangleIds.length;
			for ( let s = 0; s < LARGE_COMPONENT_SAMPLE_SIZE; s ++ ) {

				const idx = Math.floor( ( s * ( compLen - 1 ) ) / ( LARGE_COMPONENT_SAMPLE_SIZE - 1 ) );
				_sampleTriangleIds.push( componentTriangleIds[ idx ] );

			}

			hitSide = resolveComponentVote( {
				triangleIds: _sampleTriangleIds,
				classifyTriangle,
			} ).hitSide;

		} else {

			hitSide = resolveComponentSide( {
				triangleIds: componentTriangleIds,
				index: aIndex,
				position: aPosition,
				matrix: _matrix,
				targetBounds,
				classifyTriangle,
			} ).hitSide;

		}

		// find all attribute sets to append the triangle to
		_actions.length = 0;
		_builders.length = 0;
		for ( let o = 0, lo = operations.length; o < lo; o ++ ) {

			const op = getOperationAction( operations[ o ], hitSide, invert );
			if ( op !== SKIP_TRI ) {

				_actions.push( op );
				_builders.push( builders[ o ] );

			}

		}

		for ( let componentIndex = 0, l = componentTriangleIds.length; componentIndex < l; componentIndex ++ ) {

			const currId = componentTriangleIds[ componentIndex ];

			if ( _builders.length !== 0 ) {

				const i3 = 3 * currId;
				let i0 = i3 + 0;
				let i1 = i3 + 1;
				let i2 = i3 + 2;
				if ( aIndex ) {

					i0 = aIndex.getX( i0 );
					i1 = aIndex.getX( i1 );
					i2 = aIndex.getX( i2 );

				}

				const groupIndex = groupOffset === - 1 ? 0 : groupIndices[ currId ] + groupOffset;

				_tri.a.fromBufferAttribute( aPosition, i0 );
				_tri.b.fromBufferAttribute( aPosition, i1 );
				_tri.c.fromBufferAttribute( aPosition, i2 );
				if ( ! isTriDegenerate( _tri ) ) {

					for ( let k = 0, lk = _builders.length; k < lk; k ++ ) {

						const builder = _builders[ k ];
						const action = _actions[ k ];
						const invertTri = action === INVERT_TRI;
						const invert = invertTri !== invertedGeometry;
						builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i0, invert );

						if ( invert ) {

							builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i2, invert );
							builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i1, invert );

						} else {

							builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i1, invert );
							builder.appendIndexFromGeometry( a.geometry, _builderMatrix, _normalMatrix, groupIndex, i2, invert );

						}

					}

				}

			}

		}

	}

	if ( useCachedCandidateSides ) {

		_candidateSideMap.clear();

	}

}
