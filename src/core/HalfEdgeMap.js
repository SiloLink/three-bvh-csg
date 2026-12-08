import { Vector2, Vector3, Vector4 } from 'three';
import { hashNumber, hashVertex2, hashVertex3, hashVertex4 } from './utils/hashUtils.js';
import { getTriCount } from './utils/geometryUtils.js';
import { computeDisjointEdges } from './utils/computeDisjointEdges.js';

const _vec2 = new Vector2();
const _vec3 = new Vector3();
const _vec4 = new Vector4();
const _hashes = [ '', '', '' ];

export class HalfEdgeMap {

	constructor() {

		// result data
		this._data = null;
		this._disjointConnections = null;
		this._unmatchedDisjointEdges = null;
		this._unmatchedEdges = - 1;
		this._matchedEdges = - 1;
		this._pendingGeometry = null;
		this._wholeComponents = null;

		// options
		this.useDrawRange = true;
		this.useAllAttributes = false;
		this.matchDisjointEdges = false;
		this.degenerateEpsilon = 1e-8;

	}

	get data() {

		this.ensureUpdated();
		return this._data;

	}

	set data( value ) {

		this._pendingGeometry = null;
		this._data = value;

	}

	get disjointConnections() {

		this.ensureUpdated();
		return this._disjointConnections;

	}

	set disjointConnections( value ) {

		this._disjointConnections = value;

	}

	get unmatchedDisjointEdges() {

		this.ensureUpdated();
		return this._unmatchedDisjointEdges;

	}

	set unmatchedDisjointEdges( value ) {

		this._unmatchedDisjointEdges = value;

	}

	get unmatchedEdges() {

		this.ensureUpdated();
		return this._unmatchedEdges;

	}

	set unmatchedEdges( value ) {

		this._unmatchedEdges = value;

	}

	get matchedEdges() {

		this.ensureUpdated();
		return this._matchedEdges;

	}

	set matchedEdges( value ) {

		this._matchedEdges = value;

	}

	markPending( geometry ) {

		this._pendingGeometry = geometry;
		this._data = null;
		this._disjointConnections = null;
		this._unmatchedDisjointEdges = null;
		this._unmatchedEdges = - 1;
		this._matchedEdges = - 1;
		this._wholeComponents = null;

	}

	ensureUpdated() {

		if ( this._pendingGeometry !== null ) {

			const geometry = this._pendingGeometry;
			this._pendingGeometry = null;
			this.updateFrom( geometry );

		}

	}

	getSiblingTriangleIndex( triIndex, edgeIndex ) {

		this.ensureUpdated();
		const otherIndex = this._data[ triIndex * 3 + edgeIndex ];
		return otherIndex === - 1 ? - 1 : ~ ~ ( otherIndex / 3 );

	}

	getSiblingEdgeIndex( triIndex, edgeIndex ) {

		this.ensureUpdated();
		const otherIndex = this._data[ triIndex * 3 + edgeIndex ];
		return otherIndex === - 1 ? - 1 : ( otherIndex % 3 );

	}

	getDisjointSiblingTriangleIndices( triIndex, edgeIndex ) {

		this.ensureUpdated();
		const index = triIndex * 3 + edgeIndex;
		const arr = this._disjointConnections.get( index );
		return arr ? arr.map( i => ~ ~ ( i / 3 ) ) : [];

	}

	getDisjointSiblingEdgeIndices( triIndex, edgeIndex ) {

		this.ensureUpdated();
		const index = triIndex * 3 + edgeIndex;
		const arr = this._disjointConnections.get( index );
		return arr ? arr.map( i => i % 3 ) : [];

	}

	isFullyConnected() {

		this.ensureUpdated();
		return this._unmatchedEdges === 0;

	}

	updateFrom( geometry ) {

		this._pendingGeometry = null;
		this._wholeComponents = null;
		const { useAllAttributes, useDrawRange, matchDisjointEdges, degenerateEpsilon } = this;

		// attributes
		const { attributes } = geometry;
		const indexAttr = geometry.index;
		const posAttr = attributes.position;

		// get the potential number of triangles
		let triCount = getTriCount( geometry );
		const maxTriCount = triCount;

		// get the real number of triangles from the based on the draw range
		let offset = 0;
		if ( useDrawRange ) {

			offset = geometry.drawRange.start;
			if ( geometry.drawRange.count !== Infinity ) {

				triCount = ~ ~ ( geometry.drawRange.count / 3 );

			}

		}

		// initialize the connectivity buffer - 1 means no connectivity
		let data = this._data;
		if ( ! data || data.length < 3 * maxTriCount ) {

			data = new Int32Array( 3 * maxTriCount );

		}

		data.fill( - 1 );

		// iterate over all triangles
		let matchedEdges = 0;
		const unmatchedSet = matchDisjointEdges ? new Set() : null;
		const end = triCount * 3 + offset;

		if ( ! useAllAttributes ) {

			const posArray = ! posAttr.isInterleavedBufferAttribute ? posAttr.array : null;
			const idxArray = indexAttr && ! indexAttr.isInterleavedBufferAttribute ? indexAttr.array : null;

			let minHx = Infinity;
			let minHy = Infinity;
			let minHz = Infinity;
			let maxHx = - Infinity;
			let maxHy = - Infinity;
			let maxHz = - Infinity;

			if ( posArray ) {

				for ( let i = offset; i < end; i ++ ) {

					const vi = ( idxArray ? idxArray[ i ] : ( indexAttr ? indexAttr.getX( i ) : i ) ) * 3;
					const hx = hashNumber( posArray[ vi ] );
					const hy = hashNumber( posArray[ vi + 1 ] );
					const hz = hashNumber( posArray[ vi + 2 ] );
					if ( hx < minHx ) minHx = hx;
					if ( hx > maxHx ) maxHx = hx;
					if ( hy < minHy ) minHy = hy;
					if ( hy > maxHy ) maxHy = hy;
					if ( hz < minHz ) minHz = hz;
					if ( hz > maxHz ) maxHz = hz;

				}

			} else {

				for ( let i = offset; i < end; i ++ ) {

					const vi = indexAttr ? indexAttr.getX( i ) : i;
					_vec3.fromBufferAttribute( posAttr, vi );
					const hx = hashNumber( _vec3.x );
					const hy = hashNumber( _vec3.y );
					const hz = hashNumber( _vec3.z );
					if ( hx < minHx ) minHx = hx;
					if ( hx > maxHx ) maxHx = hx;
					if ( hy < minHy ) minHy = hy;
					if ( hy > maxHy ) maxHy = hy;
					if ( hz < minHz ) minHz = hz;
					if ( hz > maxHz ) maxHz = hz;

				}

			}

			const spanX = maxHx - minHx + 1;
			const spanY = maxHy - minHy + 1;
			const spanZ = maxHz - minHz + 1;
			const useNumericVertexKey =
				triCount > 0 &&
				spanX > 0 && spanY > 0 && spanZ > 0 &&
				Number.isFinite( spanX * spanY * spanZ ) &&
				spanX * spanY < Number.MAX_SAFE_INTEGER / spanZ;
			const edgeStride = Math.max( 16, triCount * 3 + 1 );
			const useNumericEdgeKey = edgeStride * edgeStride < Number.MAX_SAFE_INTEGER;

			const vertMap = new Map();
			const edgeMap = new Map();
			let v0, v1, v2;

			for ( let i = offset; i < end; i += 3 ) {

				for ( let e = 0; e < 3; e ++ ) {

					const vi = idxArray ? idxArray[ i + e ] : ( indexAttr ? indexAttr.getX( i + e ) : i + e );
					let hx, hy, hz;
					if ( posArray ) {

						const base = vi * 3;
						hx = hashNumber( posArray[ base ] );
						hy = hashNumber( posArray[ base + 1 ] );
						hz = hashNumber( posArray[ base + 2 ] );

					} else {

						_vec3.fromBufferAttribute( posAttr, vi );
						hx = hashNumber( _vec3.x );
						hy = hashNumber( _vec3.y );
						hz = hashNumber( _vec3.z );

					}

					const vKey = useNumericVertexKey
						? ( ( hx - minHx ) * spanY + ( hy - minHy ) ) * spanZ + ( hz - minHz )
						: `${ hx },${ hy },${ hz }`;
					let vid = vertMap.get( vKey );
					if ( vid === undefined ) {

						vid = vertMap.size;
						vertMap.set( vKey, vid );

					}

					if ( e === 0 ) v0 = vid;
					else if ( e === 1 ) v1 = vid;
					else v2 = vid;

				}

				for ( let e = 0; e < 3; e ++ ) {

					const a = e === 0 ? v0 : ( e === 1 ? v1 : v2 );
					const b = e === 0 ? v1 : ( e === 1 ? v2 : v0 );
					const reverseKey = useNumericEdgeKey ? b * edgeStride + a : `${ b }_${ a }`;
					const otherIndex = edgeMap.get( reverseKey );
					if ( otherIndex !== undefined ) {

						const index = i + e;
						data[ index ] = otherIndex;
						data[ otherIndex ] = index;
						edgeMap.delete( reverseKey );
						matchedEdges += 2;
						if ( unmatchedSet ) unmatchedSet.delete( otherIndex );

					} else {

						const forwardKey = useNumericEdgeKey ? a * edgeStride + b : `${ a }_${ b }`;
						const index = i + e;
						edgeMap.set( forwardKey, index );
						if ( unmatchedSet ) unmatchedSet.add( index );

					}

				}

			}

		} else {

			// runs on the assumption that there is a 1 : 1 match of edges
			const map = new Map();
			const attrKeys = Object.keys( attributes );

			for ( let i = offset; i < end; i += 3 ) {

				const i3 = i;
				for ( let e = 0; e < 3; e ++ ) {

					let i0 = i3 + e;
					if ( indexAttr ) {

						i0 = indexAttr.getX( i0 );

					}

					_hashes[ e ] = hashAllAttributes( i0, attrKeys );

				}

				for ( let e = 0; e < 3; e ++ ) {

					const nextE = ( e + 1 ) % 3;
					const vh0 = _hashes[ e ];
					const vh1 = _hashes[ nextE ];

					const reverseHash = `${ vh1 }_${ vh0 }`;
					if ( map.has( reverseHash ) ) {

						// create a reference between the two triangles and clear the hash
						const index = i3 + e;
						const otherIndex = map.get( reverseHash );
						data[ index ] = otherIndex;
						data[ otherIndex ] = index;
						map.delete( reverseHash );
						matchedEdges += 2;
						if ( unmatchedSet ) unmatchedSet.delete( otherIndex );

					} else {

						// save the triangle and triangle edge index captured in one value
						// triIndex = ~ ~ ( i0 / 3 );
						// edgeIndex = i0 % 3;
						const hash = `${ vh0 }_${ vh1 }`;
						const index = i3 + e;
						map.set( hash, index );
						if ( unmatchedSet ) unmatchedSet.add( index );

					}

				}

			}

		}

		if ( matchDisjointEdges ) {

			const {
				fragmentMap,
				disjointConnectivityMap,
			} = computeDisjointEdges( geometry, unmatchedSet, degenerateEpsilon );

			unmatchedSet.clear();
			fragmentMap.forEach( ( { forward, reverse } ) => {

				forward.forEach( ( { index } ) => unmatchedSet.add( index ) );
				reverse.forEach( ( { index } ) => unmatchedSet.add( index ) );

			} );

			this._unmatchedDisjointEdges = fragmentMap;
			this._disjointConnections = disjointConnectivityMap;
			matchedEdges = triCount * 3 - unmatchedSet.size;

		}

		this._matchedEdges = matchedEdges;
		this._unmatchedEdges = unmatchedSet ? unmatchedSet.size : triCount * 3 - matchedEdges;
		this._data = data;

		function hashAllAttributes( i, attrKeys ) {

			let result = '';
			for ( let k = 0, l = attrKeys.length; k < l; k ++ ) {

				const attr = attributes[ attrKeys[ k ] ];
				let str;
				switch ( attr.itemSize ) {

					case 1:
						str = hashNumber( attr.getX( i ) );
						break;
					case 2:
						str = hashVertex2( _vec2.fromBufferAttribute( attr, i ) );
						break;
					case 3:
						str = hashVertex3( _vec3.fromBufferAttribute( attr, i ) );
						break;
					case 4:
						str = hashVertex4( _vec4.fromBufferAttribute( attr, i ) );
						break;

				}

				if ( result !== '' ) {

					result += '|';

				}

				result += str;

			}

			return result;

		}

	}

}
