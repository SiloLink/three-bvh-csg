import { BoxGeometry, BufferAttribute, BufferGeometry, CylinderGeometry, Matrix4, SphereGeometry, Vector3 } from 'three';
import { Brush, Evaluator, HOLLOW_INTERSECTION, INTERSECTION, SUBTRACTION, computeMeshVolume } from '../src';

function createEvaluator( { attributes = [ 'position' ], useCDTClipping = true } = {} ) {

	const evaluator = new Evaluator();
	evaluator.useGroups = false;
	evaluator.consolidateGroups = false;
	evaluator.attributes = attributes;
	evaluator.useCDTClipping = useCDTClipping;
	return evaluator;

}

describe( 'CSG Intersection Fast Paths', () => {

	it( 'defers HalfEdgeMap construction during prepareGeometry and materializes transparently on demand', () => {

		const brushA = new Brush( new BoxGeometry( 1, 1, 1 ) );
		const brushB = new Brush( new BoxGeometry( 1, 1, 1 ) );
		brushB.position.set( 10, 0, 0 );
		brushA.updateMatrixWorld( true );
		brushB.updateMatrixWorld( true );

		brushA.prepareGeometry();
		brushB.prepareGeometry();
		expect( brushA.geometry.halfEdges._data ).toBeNull();
		expect( brushB.geometry.halfEdges._data ).toBeNull();

		const result = createEvaluator().evaluate( brushA, brushB, INTERSECTION );
		expect( result.geometry.index.count ).toBe( 0 );
		expect( brushA.geometry.halfEdges._data ).toBeNull();
		expect( brushB.geometry.halfEdges._data ).toBeNull();

		// Reading public HalfEdgeMap properties materializes half edges transparently.
		expect( brushA.geometry.halfEdges.unmatchedEdges ).toBe( 0 );
		expect( brushA.geometry.halfEdges.data ).not.toBeNull();
		expect( brushA.geometry.halfEdges.isFullyConnected() ).toBe( true );

		result.geometry.dispose();
		brushA.geometry.dispose();
		brushB.geometry.dispose();

	} );

	it( 'matches analytical intersection volume for asymmetric low-poly slab vs high-poly cylinder in both operand orders', () => {

		const segs = 48;
		const r = 0.25;
		const slabHeight = 0.4;
		const expectedVolume = 0.5 * segs * r * r * Math.sin( ( 2 * Math.PI ) / segs ) * slabHeight;

		const slab = new Brush( new BoxGeometry( 4, slabHeight, 4 ) );
		const pipe = new Brush( new CylinderGeometry( r, r, 3, segs, 1 ) );
		slab.updateMatrixWorld( true );
		pipe.updateMatrixWorld( true );

		for ( const attributes of [[ 'position' ], [ 'position', 'normal' ]] ) {

			const ev = createEvaluator( { attributes, useCDTClipping: true } );
			const resAB = ev.evaluate( slab, pipe, INTERSECTION );
			const resBA = ev.evaluate( pipe, slab, INTERSECTION );

			expect( computeMeshVolume( resAB ) ).toBeCloseTo( expectedVolume, 5 );
			expect( computeMeshVolume( resBA ) ).toBeCloseTo( expectedVolume, 5 );
			resAB.geometry.dispose();
			resBA.geometry.dispose();

		}

		slab.geometry.dispose();
		pipe.geometry.dispose();

	} );

	it( 'retains closed-loop hole interiors in CDT when a cylinder pierces strictly inside a single slab triangle', () => {

		const segs = 24;
		const r = 0.1;
		const slabHeight = 0.4;
		const expectedVolume = 0.5 * segs * r * r * Math.sin( ( 2 * Math.PI ) / segs ) * slabHeight;

		const slabGeo = new BoxGeometry( 4, slabHeight, 4 );
		slabGeo.translate( 0, slabHeight / 2, 0 );
		const pipeGeo = new CylinderGeometry( r, r, 2, segs, 1 );
		// Offset strictly off the slab diagonal so the 24-gon loop sits entirely inside one triangle.
		pipeGeo.translate( 0.2, slabHeight / 2, - 0.3 );

		const slab = new Brush( slabGeo );
		const pipe = new Brush( pipeGeo );
		slab.updateMatrixWorld( true );
		pipe.updateMatrixWorld( true );

		const ev = createEvaluator( { attributes: [ 'position' ], useCDTClipping: true } );
		const res = ev.evaluate( slab, pipe, INTERSECTION );
		expect( computeMeshVolume( res ) ).toBeCloseTo( expectedVolume, 6 );

		res.geometry.dispose();
		slab.geometry.dispose();
		pipe.geometry.dispose();

	} );

	it( 'filters exterior collinear slivers on nearly coincident Float32 beams in CDT mode', () => {

		const makeBox = ( min, max ) => {

			const g = new BoxGeometry( max[ 0 ] - min[ 0 ], max[ 1 ] - min[ 1 ], max[ 2 ] - min[ 2 ] );
			g.translate( ( min[ 0 ] + max[ 0 ] ) / 2, ( min[ 1 ] + max[ 1 ] ) / 2, ( min[ 2 ] + max[ 2 ] ) / 2 );
			return new Brush( g.toNonIndexed() );

		};

		const a = makeBox( [ 13.4, 9.5, - 0.18 ], [ 20.125, 11.22, 0.22 ] );
		const b = makeBox( [ 13.4, 9.5, - 0.179893 ], [ 20.205, 11.22, 0.220107 ] );
		a.updateMatrixWorld( true );
		b.updateMatrixWorld( true );

		const ev = createEvaluator( { attributes: [ 'position' ], useCDTClipping: true } );
		const res = ev.evaluate( a, b, INTERSECTION );
		res.geometry.computeBoundingBox();
		const size = res.geometry.boundingBox.getSize( new Vector3() );
		expect( size.x ).toBeCloseTo( 6.725, 4 );
		expect( size.y ).toBeCloseTo( 1.72, 4 );
		expect( size.z ).toBeCloseTo( 0.399893, 5 );

		res.geometry.dispose();
		a.geometry.dispose();
		b.geometry.dispose();

	} );

	it( 'evaluates non-indexed position-only geometries identically to indexed geometries', () => {

		const indexedA = new Brush( new BoxGeometry( 2, 2, 2 ) );
		const indexedB = new Brush( new BoxGeometry( 2, 2, 2 ) );
		indexedB.position.set( 0.5, 0.25, - 0.5 );
		indexedB.rotation.set( 0.2, 0.3, 0.1 );
		indexedA.updateMatrixWorld( true );
		indexedB.updateMatrixWorld( true );

		const rawA = indexedA.geometry.toNonIndexed();
		const posOnlyA = new BufferGeometry();
		posOnlyA.setAttribute( 'position', new BufferAttribute( new Float32Array( rawA.attributes.position.array ), 3 ) );
		const rawB = indexedB.geometry.toNonIndexed();
		const posOnlyB = new BufferGeometry();
		posOnlyB.setAttribute( 'position', new BufferAttribute( new Float32Array( rawB.attributes.position.array ), 3 ) );

		const nonIndexedA = new Brush( posOnlyA );
		const nonIndexedB = new Brush( posOnlyB );
		nonIndexedB.position.copy( indexedB.position );
		nonIndexedB.rotation.copy( indexedB.rotation );
		nonIndexedA.updateMatrixWorld( true );
		nonIndexedB.updateMatrixWorld( true );

		const evIndexed = createEvaluator( { attributes: [ 'position', 'normal' ], useCDTClipping: true } );
		const evPosOnly = createEvaluator( { attributes: [ 'position' ], useCDTClipping: true } );

		const r1 = evIndexed.evaluate( indexedA, indexedB, INTERSECTION );
		const r2 = evPosOnly.evaluate( nonIndexedA, nonIndexedB, INTERSECTION );

		expect( computeMeshVolume( r2 ) ).toBeCloseTo( computeMeshVolume( r1 ), 5 );

		r1.geometry.dispose();
		r2.geometry.dispose();
		indexedA.geometry.dispose();
		indexedB.geometry.dispose();
		rawA.dispose();
		rawB.dispose();
		posOnlyA.dispose();
		posOnlyB.dispose();

	} );

	it( 'classifies enclosed and non-enclosed high-poly whole components accurately across repeated evaluations', () => {

		const outerBox = new Brush( new BoxGeometry( 4, 4, 4 ) );
		const innerSphere = new Brush( new SphereGeometry( 0.5, 24, 16 ) );
		outerBox.updateMatrixWorld( true );
		innerSphere.updateMatrixWorld( true );

		const expectedSphereVol = computeMeshVolume( innerSphere );
		const ev = createEvaluator( { attributes: [ 'position' ], useCDTClipping: true } );

		// Fully enclosed sphere -> intersection equals sphere volume
		const enclosed = ev.evaluate( outerBox, innerSphere, INTERSECTION );
		expect( computeMeshVolume( enclosed ) ).toBeCloseTo( expectedSphereVol, 5 );
		enclosed.geometry.dispose();

		// Repeated evaluation reuses cached static whole components
		const enclosedRepeat = ev.evaluate( outerBox, innerSphere, INTERSECTION );
		expect( computeMeshVolume( enclosedRepeat ) ).toBeCloseTo( expectedSphereVol, 5 );
		enclosedRepeat.geometry.dispose();

		// Hollow shell (outer box minus inner cavity) surrounding sphere with zero intersection -> empty
		const cavity = new Brush( new BoxGeometry( 2.5, 2.5, 2.5 ) );
		cavity.updateMatrixWorld( true );
		const hollowShell = createEvaluator( { attributes: [ 'position', 'normal' ], useCDTClipping: false } )
			.evaluate( outerBox, cavity, SUBTRACTION );
		hollowShell.updateMatrixWorld( true );

		const inVoid = ev.evaluate( hollowShell, innerSphere, INTERSECTION );
		expect( inVoid.geometry.index.count ).toBe( 0 );
		inVoid.geometry.dispose();

		// Hollow intersection retains only inner sphere surface when enclosed in solid box
		const hollowInside = ev.evaluate( innerSphere, outerBox, HOLLOW_INTERSECTION );
		expect( computeMeshVolume( hollowInside ) ).toBeCloseTo( expectedSphereVol, 5 );
		hollowInside.geometry.dispose();

		outerBox.geometry.dispose();
		innerSphere.geometry.dispose();
		cavity.geometry.dispose();
		hollowShell.geometry.dispose();

	} );

	it( 'retains an enclosed rotated or sheared sphere whose transformed AABB corners protrude outside the enclosing box', () => {

		const sphere = new Brush( new SphereGeometry( 0.9, 24, 16 ) );
		const box = new Brush( new BoxGeometry( 2, 2, 2 ) );
		const expectedVol = computeMeshVolume( sphere );
		const expectedIndices = sphere.geometry.index.count;

		const ev = createEvaluator( { attributes: [ 'position', 'normal' ], useCDTClipping: true } );

		// Warm cached static components unrotated, then reuse across rotations in both operand orders.
		const angles = [
			[ 0, 0, 0 ],
			[ 0, 0, Math.PI / 4 ],
			[ 0.5, 0.7, 0.3 ],
		];
		for ( const [ rx, ry, rz ] of angles ) {

			sphere.rotation.set( rx, ry, rz );
			sphere.updateMatrixWorld( true );
			box.updateMatrixWorld( true );

			const resSB = ev.evaluate( sphere, box, INTERSECTION );
			const resBS = ev.evaluate( box, sphere, INTERSECTION );

			expect( resSB.geometry.index.count ).toBe( expectedIndices );
			expect( computeMeshVolume( resSB ) ).toBeCloseTo( expectedVol, 5 );
			expect( resBS.geometry.index.count ).toBe( expectedIndices );
			expect( computeMeshVolume( resBS ) ).toBeCloseTo( expectedVol, 5 );

			resSB.geometry.dispose();
			resBS.geometry.dispose();

		}

		// Also verify a mild shear transform that stays strictly inside Box(2,2,2).
		const shearedSphere = new Brush( new SphereGeometry( 0.8, 24, 16 ) );
		const shear = new Matrix4().makeShear( 0.15, 0, 0, 0, 0, 0 );
		shearedSphere.matrixAutoUpdate = false;
		shearedSphere.matrix.copy( shear );
		shearedSphere.updateMatrixWorld( true );
		const expectedShearedVol = computeMeshVolume( shearedSphere );

		const resShearSB = ev.evaluate( shearedSphere, box, INTERSECTION );
		const resShearBS = ev.evaluate( box, shearedSphere, INTERSECTION );
		expect( resShearSB.geometry.index.count ).toBe( expectedIndices );
		expect( computeMeshVolume( resShearSB ) ).toBeCloseTo( expectedShearedVol, 5 );
		expect( resShearBS.geometry.index.count ).toBe( expectedIndices );
		expect( computeMeshVolume( resShearBS ) ).toBeCloseTo( expectedShearedVol, 5 );

		resShearSB.geometry.dispose();
		resShearBS.geometry.dispose();
		shearedSphere.geometry.dispose();
		sphere.geometry.dispose();
		box.geometry.dispose();

	} );

} );
