import{j as e,h as ve,u as Me,a as X}from"./vendor-r3f-ChIJgG40.js";import{a as p,a1 as re}from"./vendor-misc-C3vVUBKd.js";import{E as we,h as C,C as G,a8 as ye,aC as je,g as Y,b6 as $,W as Se,aJ as be,bo as ne,bp as ie,ax as ee,aI as O,w as te,V as oe,b4 as _e,O as se,j as Ce,S as Pe,x as q,a as me,bf as J,B as ke,bg as le,X as We,Q as De,bb as Te,be as ce}from"./vendor-three-BE9VfAwg.js";import{u as de,t as Ge,g as fe}from"./index-CyqbVhUv.js";import{g as E,o as Re,h as Ne}from"./GameScene-DZf3rYt-.js";import{A as Ue,P as b,T as Z,C as ue}from"./KahvehaneEnvironment-CGUY2wq2.js";class Ae extends we{constructor(i,a={}){super(i),this.isWater=!0;const u=this,h=a.textureWidth!==void 0?a.textureWidth:512,l=a.textureHeight!==void 0?a.textureHeight:512,t=a.clipBias!==void 0?a.clipBias:0,r=a.alpha!==void 0?a.alpha:1,c=a.time!==void 0?a.time:0,n=a.waterNormals!==void 0?a.waterNormals:null,m=a.sunDirection!==void 0?a.sunDirection:new C(.70707,.70707,0),s=new G(a.sunColor!==void 0?a.sunColor:16777215),d=new G(a.waterColor!==void 0?a.waterColor:8355711),x=a.eye!==void 0?a.eye:new C(0,0,0),v=a.distortionScale!==void 0?a.distortionScale:20,M=a.side!==void 0?a.side:ye,f=a.fog!==void 0?a.fog:!1,g=new je,y=new C,w=new C,W=new C,R=new Y,N=new C(0,0,-1),P=new $,U=new C,z=new C,B=new $,A=new Y,S=new Se,H=new be(h,l),F={name:"MirrorShader",uniforms:ne.merge([ie.fog,ie.lights,{normalSampler:{value:null},mirrorSampler:{value:null},alpha:{value:1},time:{value:0},size:{value:1},distortionScale:{value:20},textureMatrix:{value:new Y},sunColor:{value:new G(8355711)},sunDirection:{value:new C(.70707,.70707,0)},eye:{value:new C},waterColor:{value:new G(5592405)}}]),vertexShader:`
				uniform mat4 textureMatrix;
				uniform float time;

				varying vec4 mirrorCoord;
				varying vec4 worldPosition;

				#include <common>
				#include <fog_pars_vertex>
				#include <shadowmap_pars_vertex>
				#include <logdepthbuf_pars_vertex>

				void main() {
					mirrorCoord = modelMatrix * vec4( position, 1.0 );
					worldPosition = mirrorCoord.xyzw;
					mirrorCoord = textureMatrix * mirrorCoord;
					vec4 mvPosition =  modelViewMatrix * vec4( position, 1.0 );
					gl_Position = projectionMatrix * mvPosition;

				#include <beginnormal_vertex>
				#include <defaultnormal_vertex>
				#include <logdepthbuf_vertex>
				#include <fog_vertex>
				#include <shadowmap_vertex>
			}`,fragmentShader:`
				uniform sampler2D mirrorSampler;
				uniform float alpha;
				uniform float time;
				uniform float size;
				uniform float distortionScale;
				uniform sampler2D normalSampler;
				uniform vec3 sunColor;
				uniform vec3 sunDirection;
				uniform vec3 eye;
				uniform vec3 waterColor;

				varying vec4 mirrorCoord;
				varying vec4 worldPosition;

				vec4 getNoise( vec2 uv ) {
					vec2 uv0 = ( uv / 103.0 ) + vec2(time / 17.0, time / 29.0);
					vec2 uv1 = uv / 107.0-vec2( time / -19.0, time / 31.0 );
					vec2 uv2 = uv / vec2( 8907.0, 9803.0 ) + vec2( time / 101.0, time / 97.0 );
					vec2 uv3 = uv / vec2( 1091.0, 1027.0 ) - vec2( time / 109.0, time / -113.0 );
					vec4 noise = texture2D( normalSampler, uv0 ) +
						texture2D( normalSampler, uv1 ) +
						texture2D( normalSampler, uv2 ) +
						texture2D( normalSampler, uv3 );
					return noise * 0.5 - 1.0;
				}

				void sunLight( const vec3 surfaceNormal, const vec3 eyeDirection, float shiny, float spec, float diffuse, inout vec3 diffuseColor, inout vec3 specularColor ) {
					vec3 reflection = normalize( reflect( -sunDirection, surfaceNormal ) );
					float direction = max( 0.0, dot( eyeDirection, reflection ) );
					specularColor += pow( direction, shiny ) * sunColor * spec;
					diffuseColor += max( dot( sunDirection, surfaceNormal ), 0.0 ) * sunColor * diffuse;
				}

				#include <common>
				#include <packing>
				#include <bsdfs>
				#include <fog_pars_fragment>
				#include <logdepthbuf_pars_fragment>
				#include <lights_pars_begin>
				#include <shadowmap_pars_fragment>
				#include <shadowmask_pars_fragment>

				void main() {

					#include <logdepthbuf_fragment>
					vec4 noise = getNoise( worldPosition.xz * size );
					vec3 surfaceNormal = normalize( noise.xzy * vec3( 1.5, 1.0, 1.5 ) );

					vec3 diffuseLight = vec3(0.0);
					vec3 specularLight = vec3(0.0);

					vec3 worldToEye = eye-worldPosition.xyz;
					vec3 eyeDirection = normalize( worldToEye );
					sunLight( surfaceNormal, eyeDirection, 100.0, 2.0, 0.5, diffuseLight, specularLight );

					float distance = length(worldToEye);

					vec2 distortion = surfaceNormal.xz * ( 0.001 + 1.0 / distance ) * distortionScale;
					vec3 reflectionSample = vec3( texture2D( mirrorSampler, mirrorCoord.xy / mirrorCoord.w + distortion ) );

					float theta = max( dot( eyeDirection, surfaceNormal ), 0.0 );
					float rf0 = 0.3;
					float reflectance = rf0 + ( 1.0 - rf0 ) * pow( ( 1.0 - theta ), 5.0 );
					vec3 scatter = max( 0.0, dot( surfaceNormal, eyeDirection ) ) * waterColor;
					vec3 albedo = mix( ( sunColor * diffuseLight * 0.3 + scatter ) * getShadowMask(), ( vec3( 0.1 ) + reflectionSample * 0.9 + reflectionSample * specularLight ), reflectance);
					vec3 outgoingLight = albedo;
					gl_FragColor = vec4( outgoingLight, alpha );

					#include <tonemapping_fragment>
					#include <colorspace_fragment>
					#include <fog_fragment>	
				}`},k=new ee({name:F.name,uniforms:ne.clone(F.uniforms),vertexShader:F.vertexShader,fragmentShader:F.fragmentShader,lights:!0,side:M,fog:f});k.uniforms.mirrorSampler.value=H.texture,k.uniforms.textureMatrix.value=A,k.uniforms.alpha.value=r,k.uniforms.time.value=c,k.uniforms.normalSampler.value=n,k.uniforms.sunColor.value=s,k.uniforms.waterColor.value=d,k.uniforms.sunDirection.value=m,k.uniforms.distortionScale.value=v,k.uniforms.eye.value=x,u.material=k,u.onBeforeRender=function(j,V,L){if(w.setFromMatrixPosition(u.matrixWorld),W.setFromMatrixPosition(L.matrixWorld),R.extractRotation(u.matrixWorld),y.set(0,0,1),y.applyMatrix4(R),U.subVectors(w,W),U.dot(y)>0)return;U.reflect(y).negate(),U.add(w),R.extractRotation(L.matrixWorld),N.set(0,0,-1),N.applyMatrix4(R),N.add(W),z.subVectors(w,N),z.reflect(y).negate(),z.add(w),S.position.copy(U),S.up.set(0,1,0),S.up.applyMatrix4(R),S.up.reflect(y),S.lookAt(z),S.far=L.far,S.updateMatrixWorld(),S.projectionMatrix.copy(L.projectionMatrix),A.set(.5,0,0,.5,0,.5,0,.5,0,0,.5,.5,0,0,0,1),A.multiply(S.projectionMatrix),A.multiply(S.matrixWorldInverse),g.setFromNormalAndCoplanarPoint(y,w),g.applyMatrix4(S.matrixWorldInverse),P.set(g.normal.x,g.normal.y,g.normal.z,g.constant);const D=S.projectionMatrix;B.x=(Math.sign(P.x)+D.elements[8])/D.elements[0],B.y=(Math.sign(P.y)+D.elements[9])/D.elements[5],B.z=-1,B.w=(1+D.elements[10])/D.elements[14],P.multiplyScalar(2/P.dot(B)),D.elements[2]=P.x,D.elements[6]=P.y,D.elements[10]=P.z+1-t,D.elements[14]=P.w,x.setFromMatrixPosition(L.matrixWorld);const Q=j.getRenderTarget(),ge=j.xr.enabled,xe=j.shadowMap.autoUpdate;u.visible=!1,j.xr.enabled=!1,j.shadowMap.autoUpdate=!1,j.setRenderTarget(H),j.state.buffers.depth.setMask(!0),j.autoClear===!1&&j.clear(),j.render(V,S),u.visible=!0,j.xr.enabled=ge,j.shadowMap.autoUpdate=xe,j.setRenderTarget(Q);const ae=L.viewport;ae!==void 0&&j.state.viewport(ae)}}}const I=-.55;function T(o,i,a){const u=Math.min(1,Math.max(0,(a-o)/(i-o)));return u*u*(3-2*u)}function Le(o,i){let a=0;return a+=Math.sin(o*.17+i*.13)*.42,a+=Math.cos(o*.11-i*.21+1.4)*.34,a+=Math.sin(o*.37-i*.29+.7)*.16,a+=Math.cos(o*.71+i*.63+2.1)*.08,a}function _(o,i){const a=T(-2.4,3.8,i),u=3.8+(1-T(-24,-2,i))*12.5,h=T(u*.72,u+6.5,Math.abs(o));let l=Math.max(a,h);const t=Math.hypot((o+22)/11.5,(i+18)/8.5),r=Math.hypot((o-23)/12.5,(i+20)/9.2),c=Math.max(1-T(.45,1.15,t),1-T(.42,1.18,r));l=Math.max(l,c*.92);const n=-2.15;let s=n+(-.22-n)*l;const d=T(6,28,i)*3.8,x=T(10.5,32,Math.abs(o))*3.2*T(-10,4,i),v=c*1.65;s+=d+x+v;const M=Le(o,i);s+=M*(.14+l*.42);const f=Math.hypot(o-5.35,i+1.55),g=1-T(1.3,3.8,f);s=s*(1-g)+(-.04+M*.035)*g;const y=Math.hypot(o-6.8,i-1.35),w=1-T(1.4,3.6,y);s=s*(1-w)+(-.06+M*.035)*w;const W=1-T(2.4,3.65,Math.abs(o)),R=1-T(2.1,3.35,Math.abs(i)),N=W*R;if(N>0){const P=-.82+T(-2.4,2.4,i)*.54;s=s*(1-N)+P*N}return s}function Be(){const o=new O(96,96,128,128);o.rotateX(-Math.PI/2);const i=o.attributes.position;for(let a=0;a<i.count;a++){const u=i.getX(a),h=i.getZ(a);i.setY(a,_(u,h))}return i.needsUpdate=!0,o.computeVertexNormals(),o}function Ee(o,i,a){const u=new te({map:o.map,normalMap:o.normalMap,normalScale:new oe(.85,.85),roughnessMap:o.roughnessMap,roughness:.94,metalness:.02,color:"#9b9676"});return u.onBeforeCompile=h=>{h.uniforms.uGrassMap={value:i.map},h.uniforms.uRockMap={value:a.map},h.uniforms.uWaterLevel={value:I},h.vertexShader=h.vertexShader.replace("#include <common>",`#include <common>
varying vec3 vDogaWorldPos;
varying vec3 vDogaWorldNormal;`).replace("#include <worldpos_vertex>",`#include <worldpos_vertex>
vec4 dogaWp = vec4( transformed, 1.0 );
#ifdef USE_INSTANCING
  dogaWp = instanceMatrix * dogaWp;
#endif
dogaWp = modelMatrix * dogaWp;
vDogaWorldPos = dogaWp.xyz;
vDogaWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );`),h.fragmentShader=h.fragmentShader.replace("#include <common>",`#include <common>
uniform sampler2D uGrassMap;
uniform sampler2D uRockMap;
uniform float uWaterLevel;
varying vec3 vDogaWorldPos;
varying vec3 vDogaWorldNormal;

float dogaHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float dogaNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(dogaHash(i + vec2(0.0, 0.0)), dogaHash(i + vec2(1.0, 0.0)), u.x),
    mix(dogaHash(i + vec2(0.0, 1.0)), dogaHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}`).replace("#include <map_fragment>",`#include <map_fragment>
vec2 wpUv = vDogaWorldPos.xz;
vec3 grassCol = texture2D(uGrassMap, wpUv * 0.28).rgb * vec3(0.76, 0.88, 0.58);
vec3 rockCol = texture2D(uRockMap, wpUv * 0.34).rgb * vec3(0.82, 0.80, 0.76);
float macro = dogaNoise(wpUv * 0.09) * 0.65 + dogaNoise(wpUv * 0.27) * 0.35;
float grassMask = smoothstep(uWaterLevel + 0.14, uWaterLevel + 0.58, vDogaWorldPos.y) * smoothstep(0.18, 0.62, macro);
float slopeRock = 1.0 - smoothstep(0.58, 0.84, vDogaWorldNormal.y);
float shorePebble = (1.0 - smoothstep(uWaterLevel - 0.1, uWaterLevel + 0.28, vDogaWorldPos.y)) * 0.65;
diffuseColor.rgb = mix(diffuseColor.rgb, grassCol, grassMask * 0.84);
diffuseColor.rgb = mix(diffuseColor.rgb, rockCol, clamp(slopeRock + shorePebble, 0.0, 1.0));
// Macro anti-tiling tonal variation
diffuseColor.rgb *= mix(0.82, 1.14, macro);
// Wet shoreline darkening right at water level
float wetMask = 1.0 - smoothstep(uWaterLevel - 0.05, uWaterLevel + 0.34, vDogaWorldPos.y);
diffuseColor.rgb *= mix(1.0, 0.36, wetMask);`).replace("#include <roughnessmap_fragment>",`#include <roughnessmap_fragment>
float wetRoughMask = 1.0 - smoothstep(uWaterLevel - 0.05, uWaterLevel + 0.34, vDogaWorldPos.y);
roughnessFactor = mix(roughnessFactor, 0.2, wetRoughMask);`)},u.customProgramCacheKey=()=>"doga-cove-terrain-v1",u}const pe=[14,11.5,-20],he=new C(...pe).normalize(),Ie=()=>{const o=p.useRef(null),{shadowsEnabled:i,shadowMapSize:a}=p.useMemo(()=>fe(),[]);return p.useEffect(()=>{o.current&&(o.current.target.position.set(0,.4,0),o.current.target.updateMatrixWorld())},[]),e.jsx("directionalLight",{ref:o,position:pe,color:"#ffe0b5",intensity:3.1,castShadow:i,"shadow-mapSize":[a,a],"shadow-camera-left":-9,"shadow-camera-right":9,"shadow-camera-top":9,"shadow-camera-bottom":-9,"shadow-camera-near":2,"shadow-camera-far":44,"shadow-bias":-3e-4,"shadow-normalBias":.018,"shadow-radius":2.4})},ze=()=>{const o=de(),i=p.useMemo(()=>Re(),[]),{gl:a}=Me(),u=p.useMemo(()=>{if(o.waterTextureSize===0)return null;const h=new O(180,140),l=new Ae(h,{textureWidth:o.waterTextureSize,textureHeight:o.waterTextureSize,waterNormals:i,sunDirection:he.clone(),sunColor:16769202,waterColor:862259,distortionScale:.95,fog:!0});l.rotation.x=-Math.PI/2,l.position.set(0,I,-16);const t=l.material.uniforms;t.size&&(t.size.value=5.5),t.alpha&&(t.alpha.value=1);const r=new $,c=new $,n=l.onBeforeRender;return l.onBeforeRender=function(m,s,d,x,v,M){if(s.overrideMaterial!==null)return;m.getViewport(r),m.getScissor(c);const f=m.getScissorTest(),g=m.autoClear;try{n.call(this,m,s,d,x,v,M)}finally{m.autoClear=g,m.setViewport(r),m.setScissor(c),m.setScissorTest(f)}},l},[o.waterTextureSize,i]);return p.useEffect(()=>{if(u)return()=>{var t,r;u.geometry.dispose();const h=u.material,l=(r=(t=h.uniforms)==null?void 0:t.mirrorSampler)==null?void 0:r.value;l&&typeof l.dispose=="function"&&l.dispose(),h.dispose()}},[u,a]),X((h,l)=>{var t;if(u){const r=u.material;(t=r.uniforms)!=null&&t.time&&(r.uniforms.time.value+=l*.45)}else i.offset.x=(i.offset.x+l*.012)%1,i.offset.y=(i.offset.y+l*.007)%1}),u?e.jsx("primitive",{object:u}):e.jsxs("mesh",{position:[0,I,-16],rotation:[-Math.PI/2,0,0],children:[e.jsx("planeGeometry",{args:[160,120]}),e.jsx("meshPhysicalMaterial",{color:"#14323a",roughness:.22,metalness:.18,clearcoat:.45,envMapIntensity:1.15,normalMap:i,normalScale:new oe(.32,.32)})]})};function K(o){let i=o>>>0;return()=>(i=i*1664525+1013904223>>>0,i/4294967296)}function Fe(){const o=K(202612),i=[],a=[],u=8.4,h=new le(.055,.24,u,12,8);h.translate(0,u*.5,0);const l=h.attributes.position;for(let s=0;s<l.count;s++){const d=l.getX(s),x=l.getY(s),v=l.getZ(s),M=x/u;let f=d+Math.sin(M*2.4)*.08,g=v+Math.cos(M*1.9)*.06;if(x<.95){const y=1-x/.95,w=Math.atan2(v,d),W=1+y*y*(.58+Math.sin(w*5)*.28);f=d*W,g=v*W}l.setX(s,f),l.setZ(s,g)}h.computeVertexNormals(),i.push(h.toNonIndexed());const t=2.3999632;for(let s=0;s<18;s++){const d=s/17,x=u*(.22+d*.65),v=s*t+(o()-.5)*.2,M=(.78-d*.45)*(.88+o()*.2),f=new le(.014,.038*(1-d*.42),M,5,1);f.translate(0,M*.5,0),f.rotateZ(-Math.PI*.5+(.08+d*.28)),f.rotateY(v),f.translate(0,x,0),f.computeVertexNormals(),i.push(f.toNonIndexed())}const r=new C(0,u*.58,0),c=(s,d,x,v,M,f,g,y)=>{const w=new O(M,f,2,2);w.translate(0,f*.5,0);const W=w.attributes.position;for(let j=0;j<W.count;j++){const V=W.getX(j),D=W.getY(j)/f,Q=Math.abs(V)/(M*.5);W.setZ(j,-D*D*f*.24-Q*M*.09)}const R=new De().setFromEuler(new Te(x,d,v,"YXZ")),N=new Y().compose(s,R,new C(1,1,1));w.applyMatrix4(N);const P=w.toNonIndexed(),U=P.attributes.position,z=new ce(U.count*3,3),B=new ce(U.count*3,3),A=new C,S=new C,H=new G("#e6efda"),F=new G("#7b916c"),k=new G;for(let j=0;j<U.count;j++){A.fromBufferAttribute(U,j),S.subVectors(A,r),S.y+=1.8,S.normalize(),z.setXYZ(j,S.x,S.y,S.z);const V=Math.min(1,Math.hypot(A.x,A.z)/2.2),L=Math.min(1,Math.max(0,(A.y-u*.2)/(u*.85))),D=g+(y-g)*Math.max(V,L*.55);k.copy(F).lerp(H,D),B.setXYZ(j,k.r,k.g,k.b)}P.setAttribute("normal",z),P.setAttribute("color",B),a.push(P)};for(let s=0;s<38;s++){const d=s/37,x=u*(.18+d*.7),v=s*t+(o()-.5)*.25,M=(2.35-d*1.35)*(.88+o()*.24),f=(2.75-d*1.55)*(.88+o()*.22),g=We.lerp(1.42,.42,Math.pow(d,.85))+(o()-.5)*.22,y=(o()-.5)*.32,w=new C(Math.sin(d*2.4)*.06,x,Math.cos(d*1.9)*.05);c(w,v,g,y,M,f,.42+d*.25,.94+d*.12)}for(let s=0;s<6;s++){const d=s/6*Math.PI*2+.3;c(new C(0,u*.87,0),d,.26,0,1.05,1.45,.55,1.05)}const n=re(i,!1),m=re(a,!1);if(i.forEach(s=>s.dispose()),a.forEach(s=>s.dispose()),!n||!m)throw new Error("Failed to merge pine tree geometries");return{trunkGeom:n,foliageGeom:m}}const Ve=()=>{const o=p.useMemo(()=>E("bark_brown_01",1.2,3),[]),{trunkGeom:i,foliageGeom:a}=p.useMemo(()=>Fe(),[]),u=p.useRef({uTime:{value:0}}),h=p.useMemo(()=>{const m=new Ce().load("./models/kahve/textures/pine_bough/diff.png");return m.colorSpace=Pe,m.anisotropy=Math.min(4,fe().maxAnisotropy),m},[]),l=p.useMemo(()=>{const n=new te({map:h,vertexColors:!0,alphaTest:.42,side:q,roughness:.84,metalness:0,envMapIntensity:.95});return n.onBeforeCompile=m=>{m.uniforms.uTime=u.current.uTime,m.uniforms.uSunDir={value:he},m.vertexShader=m.vertexShader.replace("#include <common>",`#include <common>
uniform float uTime;
varying float vPineH;`).replace("#include <begin_vertex>",`#include <begin_vertex>
float pineInstPhase = 0.0;
#ifdef USE_INSTANCING
  pineInstPhase = instanceMatrix[3][0] * 0.43 + instanceMatrix[3][2] * 0.31;
#endif
float hMask = clamp((position.y - 1.4) / 6.8, 0.0, 1.0);
vPineH = hMask;
float tipMask = clamp(length(position.xz) / 2.2, 0.0, 1.0);
float sway = sin(uTime * 1.15 + pineInstPhase + position.y * 0.32) * 0.095 * hMask * (0.35 + tipMask * 0.65);
float flutter = cos(uTime * 2.4 + pineInstPhase * 2.0 + position.x * 1.4) * 0.028 * tipMask;
transformed.x += sway + flutter;
transformed.z += sway * 0.55 - flutter * 0.4;`),m.fragmentShader=m.fragmentShader.replace("#include <common>",`#include <common>
uniform vec3 uSunDir;
varying float vPineH;`).replace("#include <dithering_fragment>",`// Clamped subsurface backlight glow when pine needles face the alpine sun
vec3 pineView = normalize(vViewPosition + vec3(1e-6));
vec3 pineSunView = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz + vec3(1e-6));
float sss = clamp(pow(max(0.0, dot(-pineView, pineSunView)), 3.0) * (0.35 + vPineH * 0.65), 0.0, 0.35);
gl_FragColor.rgb += vec3(0.22, 0.28, 0.11) * sss * 0.42;
#include <dithering_fragment>`)},n.customProgramCacheKey=()=>"doga-pine-foliage-v2",n},[h]),t=p.useRef(null),r=p.useRef(null),c=p.useMemo(()=>{const n=K(84217),m=[],s=(x,v,M=.78,f=1.45)=>{if(Math.abs(x)<4.1&&Math.abs(v)<3.6||Math.hypot(x-5.35,v+1.55)<2.35||Math.hypot(x-6.8,v-1.35)<2.25||_(x,v)<I+.35)return!1;for(const g of m)if(Math.hypot(g.x-x,g.z-v)<2.1)return!1;return m.push({x,z:v,s:M+n()*(f-M),yaw:n()*Math.PI*2,leanX:(n()-.5)*.07,leanZ:(n()-.5)*.07}),!0};s(-5.4,-2.6,1,1.12),s(7.6,-3.2,1.02,1.18),s(-6.8,-.5,.95,1.15),s(9.2,-.8,1.05,1.25);let d=0;for(;m.length<120&&d<1800;){d++;const x=n();let v=0,M=0;x<.52?(v=(n()-.5)*68,M=4.2+n()*36):x<.76?(v=-5.2-n()*31,M=-28+n()*34):(v=5.2+n()*31,M=-28+n()*34);const g=Math.hypot(v,M)>18?1.15:.82;s(v,M,g,g+.55)}return m},[]);return p.useEffect(()=>{const n=t.current,m=r.current;if(!n||!m)return;const s=new se;c.forEach((d,x)=>{const v=_(d.x,d.z)-.36;s.position.set(d.x,v,d.z),s.rotation.set(d.leanX,d.yaw,d.leanZ),s.scale.set(d.s,d.s*(.92+x%5*.04),d.s),s.updateMatrix(),n.setMatrixAt(x,s.matrix),m.setMatrixAt(x,s.matrix)}),n.count=c.length,m.count=c.length,n.instanceMatrix.needsUpdate=!0,m.instanceMatrix.needsUpdate=!0},[c]),X(n=>{u.current.uTime.value=n.clock.elapsedTime}),p.useEffect(()=>()=>{i.dispose(),a.dispose(),l.dispose(),h.dispose()},[i,a,l,h]),e.jsxs("group",{children:[e.jsx("instancedMesh",{ref:t,args:[i,void 0,c.length],castShadow:!1,receiveShadow:!0,children:e.jsx("meshStandardMaterial",{map:o.map,normalMap:o.normalMap,roughnessMap:o.roughnessMap,roughness:.94,color:"#6e543e"})}),e.jsx("instancedMesh",{ref:r,args:[a,l,c.length],castShadow:!1,receiveShadow:!0})]})},Xe=({count:o})=>{const i=p.useRef(null),a=p.useRef({uTime:{value:0}}),u=p.useMemo(()=>{const l=new O(.042,.38,1,3);l.translate(0,.19,0);const t=l.attributes.position,r=new Float32Array(t.count*3),c=new G("#23361a"),n=new G("#96a656"),m=new G;for(let s=0;s<t.count;s++){const x=t.getY(s)/.38;t.setX(s,t.getX(s)*(1-x*.92)),t.setZ(s,x*x*.095),m.copy(c).lerp(n,Math.pow(x,.78)),r[s*3]=m.r,r[s*3+1]=m.g,r[s*3+2]=m.b}return l.setAttribute("color",new me(r,3)),l.computeVertexNormals(),l},[]),h=p.useMemo(()=>{const l=new te({vertexColors:!0,roughness:.78,metalness:0,side:q});return l.onBeforeCompile=t=>{t.uniforms.uTime=a.current.uTime,t.vertexShader=t.vertexShader.replace("#include <common>",`#include <common>
uniform float uTime;`).replace("#include <begin_vertex>",`#include <begin_vertex>
float gH = clamp(position.y / 0.34, 0.0, 1.0);
vec2 gWorldXZ = vec2(0.0);
#ifdef USE_INSTANCING
  gWorldXZ = vec2(instanceMatrix[3][0], instanceMatrix[3][2]);
#endif
float gust = sin(uTime * 1.9 + gWorldXZ.x * 0.45 + gWorldXZ.y * 0.35) * 0.085
           + cos(uTime * 3.1 + gWorldXZ.x * 1.1) * 0.025;
transformed.x += gust * gH * gH;
transformed.z += gust * 0.45 * gH * gH;`)},l.customProgramCacheKey=()=>"doga-wind-grass-v1",l},[]);return p.useEffect(()=>{const l=i.current;if(!l)return;const t=K(55109),r=new se,c=new G;let n=0,m=0;for(;n<o&&m<o*16;){m++;const s=t()<.8,d=s?(t()-.5)*18.5:(t()-.5)*28,x=s?-5.5+t()*12:-7.5+t()*19;if(Math.abs(d)<3.45&&Math.abs(x)<2.95||Math.hypot(d-5.35,x+1.55)<1.1)continue;const v=_(d,x);if(v<I+.16||v>2.4)continue;const M=Math.min(8,o-n),f=.8+t()*.35;for(let g=0;g<M;g++){const y=d+(t()-.5)*.38,w=x+(t()-.5)*.38,W=_(y,w)-.025;r.position.set(y,W,w),r.rotation.set((t()-.5)*.22,t()*Math.PI*2,(t()-.5)*.18);const R=.72+t()*.9;r.scale.set(.85+t()*.45,R,1),r.updateMatrix(),l.setMatrixAt(n,r.matrix),c.setRGB(f*(.94+t()*.12),f,f*.88),l.setColorAt(n,c),n++}}l.count=n,l.instanceMatrix.needsUpdate=!0,l.instanceColor&&(l.instanceColor.needsUpdate=!0)},[o]),X(l=>{a.current.uTime.value=l.clock.elapsedTime}),p.useEffect(()=>()=>{u.dispose(),h.dispose()},[u,h]),e.jsx("instancedMesh",{ref:i,args:[u,h,o],receiveShadow:!0,castShadow:!1})},He=()=>{const o=p.useMemo(()=>E("oak_veneer_01",.25,2.4),[]),i=p.useMemo(()=>E("bark_brown_01",1.2,2),[]),a=p.useRef(null),u=p.useRef([]),h=42;p.useEffect(()=>{const t=a.current;if(!t)return;const r=K(7703),c=new se,n=new G;for(let m=0;m<h;m++){const s=-3.11+m/(h-1)*6.22,d=(r()-.5)*.004,x=(r()-.5)*.04;c.position.set(s,-.022+d,x),c.rotation.set((r()-.5)*.005,(r()-.5)*.004,(r()-.5)*.008),c.scale.set(1,1,1),c.updateMatrix(),t.setMatrixAt(m,c.matrix);const v=.72+r()*.34;n.setRGB(v*1.02,v*.94,v*.85),t.setColorAt(m,n)}t.instanceMatrix.needsUpdate=!0,t.instanceColor&&(t.instanceColor.needsUpdate=!0)},[]),X(t=>{const r=t.clock.elapsedTime;u.current.forEach((c,n)=>{c&&(c.rotation.z=Math.sin(r*1.25+n*1.7)*.045,c.rotation.x=Math.cos(r*.95+n*2.1)*.025)})});const l=[[-2.95,-2.55],[0,-2.55],[2.95,-2.55],[-2.95,0],[2.95,0],[-2.95,2.55],[2.95,2.55]];return e.jsxs("group",{children:[e.jsxs("instancedMesh",{ref:a,args:[void 0,void 0,h],receiveShadow:!0,castShadow:!0,children:[e.jsx("boxGeometry",{args:[.141,.044,5.56]}),e.jsx("meshStandardMaterial",{map:o.map,normalMap:o.normalMap,normalScale:new oe(.85,.85),roughnessMap:o.roughnessMap,roughness:.84,color:"#a87950"})]}),e.jsxs("mesh",{position:[0,-.1,-2.76],children:[e.jsx("boxGeometry",{args:[6.44,.14,.08]}),e.jsx("meshStandardMaterial",{color:"#4e3622",map:o.map,roughness:.88})]}),e.jsxs("mesh",{position:[0,-.1,2.76],children:[e.jsx("boxGeometry",{args:[6.44,.14,.08]}),e.jsx("meshStandardMaterial",{color:"#4e3622",map:o.map,roughness:.88})]}),e.jsxs("mesh",{position:[-3.21,-.1,0],children:[e.jsx("boxGeometry",{args:[.08,.14,5.6]}),e.jsx("meshStandardMaterial",{color:"#4e3622",map:o.map,roughness:.88})]}),e.jsxs("mesh",{position:[3.21,-.1,0],children:[e.jsx("boxGeometry",{args:[.08,.14,5.6]}),e.jsx("meshStandardMaterial",{color:"#4e3622",map:o.map,roughness:.88})]}),l.map(([t,r],c)=>e.jsxs("group",{position:[t,0,r],children:[e.jsxs("mesh",{position:[0,-.68,0],children:[e.jsx("cylinderGeometry",{args:[.105,.115,1.32,10]}),e.jsx("meshStandardMaterial",{color:"#4a3524",map:i.map,roughness:.92})]}),e.jsxs("mesh",{position:[0,I+.05,0],children:[e.jsx("cylinderGeometry",{args:[.116,.122,.28,10]}),e.jsx("meshStandardMaterial",{color:"#1f1e17",roughness:.28})]})]},`pile_${c}`)),e.jsxs("mesh",{position:[0,.87,-2.68],castShadow:!0,children:[e.jsx("boxGeometry",{args:[6.18,.065,.13]}),e.jsx("meshStandardMaterial",{color:"#5e4129",map:o.map,roughness:.8})]}),e.jsxs("mesh",{position:[0,.48,-2.68],children:[e.jsx("boxGeometry",{args:[6,.055,.07]}),e.jsx("meshStandardMaterial",{color:"#523823",roughness:.85})]}),Array.from({length:13},(t,r)=>e.jsxs("mesh",{position:[-2.75+r*.458,.44,-2.68],children:[e.jsx("boxGeometry",{args:[.044,.82,.044]}),e.jsx("meshStandardMaterial",{color:"#553a24",roughness:.86})]},`bz_${r}`)),e.jsxs("mesh",{position:[-3.08,.87,0],castShadow:!0,children:[e.jsx("boxGeometry",{args:[.13,.065,5.48]}),e.jsx("meshStandardMaterial",{color:"#5e4129",map:o.map,roughness:.8})]}),e.jsxs("mesh",{position:[-3.08,.48,0],children:[e.jsx("boxGeometry",{args:[.07,.055,5.32]}),e.jsx("meshStandardMaterial",{color:"#523823",roughness:.85})]}),Array.from({length:11},(t,r)=>e.jsxs("mesh",{position:[-3.08,.44,-2.3+r*.46],children:[e.jsx("boxGeometry",{args:[.044,.82,.044]}),e.jsx("meshStandardMaterial",{color:"#553a24",roughness:.86})]},`bx_${r}`)),[[-3.02,-2.62,1],[3.02,-2.62,-1],[-3.02,2.55,1],[3.02,2.55,-1]].map(([t,r,c],n)=>e.jsxs("group",{position:[t,0,r],children:[e.jsxs("mesh",{position:[0,1.44,0],castShadow:!0,receiveShadow:!0,children:[e.jsx("boxGeometry",{args:[.18,2.88,.18]}),e.jsx("meshStandardMaterial",{color:"#563a24",map:i.map,roughness:.86})]}),e.jsxs("mesh",{position:[0,2.82,0],children:[e.jsx("boxGeometry",{args:[.21,.1,.21]}),e.jsx("meshStandardMaterial",{color:"#201f1d",metalness:.84,roughness:.42})]}),e.jsxs("mesh",{position:[c*.22,2.62,0],rotation:[0,0,-c*Math.PI/4],children:[e.jsx("boxGeometry",{args:[.085,.56,.085]}),e.jsx("meshStandardMaterial",{color:"#4b321e",roughness:.86})]})]},`pg_${n}`)),[-2.62,2.55].map((t,r)=>e.jsxs("mesh",{position:[0,2.92,t],castShadow:!0,children:[e.jsx("boxGeometry",{args:[6.52,.18,.2]}),e.jsx("meshStandardMaterial",{color:"#4b321e",roughness:.86})]},`hb_${r}`)),Array.from({length:9},(t,r)=>e.jsxs("mesh",{position:[-2.9+r*.725,3.04,-.03],children:[e.jsx("boxGeometry",{args:[.09,.12,5.62]}),e.jsx("meshStandardMaterial",{color:"#5d3f26",roughness:.88})]},`rf_${r}`)),e.jsx(p.Suspense,{fallback:null,children:[[-1.75,2.84,-2.18],[0,2.84,-2.18],[1.75,2.84,-2.18]].map(([t,r,c],n)=>e.jsxs("group",{ref:m=>{u.current[n]=m},position:[t,r,c],children:[e.jsxs("mesh",{position:[0,-.18,0],children:[e.jsx("cylinderGeometry",{args:[.006,.006,.36,6]}),e.jsx("meshStandardMaterial",{color:"#1f1e1d",metalness:.82,roughness:.4})]}),e.jsxs("group",{position:[0,-.44,0],children:[e.jsx(b,{slug:"wooden_lantern_01",scale:.82,groundToZero:!1,castShadow:!1}),e.jsxs("mesh",{position:[0,.13,0],children:[e.jsx("sphereGeometry",{args:[.038,10,8]}),e.jsx("meshBasicMaterial",{color:[2.8,1.8,.85],toneMapped:!1})]})]})]},`lan_${n}`))})]})},Ze=()=>{const o=p.useRef(null),i=p.useRef(null),a=p.useMemo(()=>Ne(),[]),u=p.useMemo(()=>new ee({uniforms:{uTime:{value:0}},transparent:!0,depthWrite:!1,toneMapped:!1,side:q,blending:J,vertexShader:`
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,fragmentShader:`
          uniform float uTime;
          varying vec2 vUv;

          float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
          float noise(vec2 p) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            vec2 u = f * f * (3.0 - 2.0 * f);
            return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
                       mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
          }
          float fbm(vec2 p) {
            float v = 0.0; float a = 0.5;
            for (int i = 0; i < 4; i++) {
              v += a * noise(p); p *= 2.08; a *= 0.5;
            }
            return v;
          }
          void main() {
            vec2 uv = vUv;
            float n = fbm(vec2(uv.x * 3.8, uv.y * 2.6 - uTime * 3.4));
            float sway = (n - 0.5) * 0.28 * uv.y;
            float dx = abs(uv.x - 0.5 + sway);
            float edgeW = max(0.06, 0.46 * (1.0 - uv.y * 0.85));
            float shape = 1.0 - smoothstep(0.02, edgeW, dx);
            float vertical = smoothstep(0.0, 0.14, uv.y) * (1.0 - smoothstep(0.18, 1.0, uv.y + n * 0.32));
            float alpha = clamp(shape * vertical * (0.85 + n * 0.55), 0.0, 1.0);
            vec3 col = mix(vec3(2.4, 0.55, 0.08), vec3(3.2, 2.0, 0.6), smoothstep(0.25, 0.82, alpha * (1.0 - uv.y * 0.45)));
            gl_FragColor = vec4(col * alpha, alpha);
          }
        `}),[]),h=p.useMemo(()=>{const t=new Float32Array(42);for(let c=0;c<14;c++)t[c*3]=Math.sin(c*19.3)*.22,t[c*3+1]=c/14*1.15,t[c*3+2]=Math.cos(c*23.7)*.22;const r=new ke;return r.setAttribute("position",new me(t,3)),r},[]);return X((l,t)=>{const r=l.clock.elapsedTime;if(u.uniforms.uTime.value=r,o.current&&(o.current.intensity=3.2*(.88+Math.sin(r*7.1)*.08+Math.sin(r*13.3)*.04)),i.current){const c=i.current.geometry.attributes.position;for(let n=0;n<c.count;n++){let m=c.getY(n)+t*(.35+n%3*.14);m>1.25&&(m=.08),c.setY(n,m),c.setX(n,Math.sin(r*1.8+n*2.1)*.18*(.4+m*.6))}c.needsUpdate=!0}}),p.useEffect(()=>()=>{u.dispose(),h.dispose()},[u,h]),e.jsxs("group",{position:[0,.12,0],children:[e.jsx("pointLight",{ref:o,position:[0,.42,0],color:"#ff8e3c",intensity:3,distance:6.5,decay:2}),e.jsxs("mesh",{position:[0,-.02,0],rotation:[-Math.PI/2,0,0],children:[e.jsx("circleGeometry",{args:[.42,16]}),e.jsx("meshStandardMaterial",{color:"#1e1916",roughness:.98})]}),[[-.14,.02,.08,.065],[.12,.02,-.09,.058],[.02,.03,.02,.072],[-.08,.015,-.14,.052],[.16,.015,.06,.048],[-.18,.01,-.02,.045],[.06,.02,.16,.052],[-.02,.025,-.08,.06]].map(([l,t,r,c],n)=>e.jsxs("mesh",{position:[l,t,r],rotation:[n*.7,n*1.1,0],children:[e.jsx("icosahedronGeometry",{args:[c,0]}),e.jsx("meshStandardMaterial",{color:"#211410",emissive:"#d9440c",emissiveIntensity:1.65,roughness:.9,toneMapped:!1})]},`coal_${n}`)),[0,1.05,2.1,3.15].map((l,t)=>e.jsxs("mesh",{position:[Math.cos(l)*.11,.12,Math.sin(l)*.11],rotation:[.52,l,Math.PI/2],children:[e.jsx("cylinderGeometry",{args:[.04,.052,.56,8]}),e.jsx("meshStandardMaterial",{color:"#2b1c12",roughness:.96})]},`flog_${t}`)),e.jsx("mesh",{position:[0,.36,0],material:u,children:e.jsx("planeGeometry",{args:[.62,.72]})}),e.jsx("mesh",{position:[0,.36,0],rotation:[0,Math.PI/2,0],material:u,children:e.jsx("planeGeometry",{args:[.62,.72]})}),e.jsx("points",{ref:i,geometry:h,children:e.jsx("pointsMaterial",{map:a,color:[3,1.4,.45],size:.075,transparent:!0,opacity:.9,depthWrite:!1,blending:J,toneMapped:!1})})]})},Ye=()=>{const o=p.useMemo(()=>new ee({transparent:!0,depthWrite:!1,side:q,blending:J,vertexShader:`
          varying vec2 vUv;
          void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
        `,fragmentShader:`
          varying vec2 vUv;
          void main() {
            float horiz = smoothstep(0.0, 0.35, vUv.x) * (1.0 - smoothstep(0.65, 1.0, vUv.x));
            float vert = smoothstep(0.0, 0.25, vUv.y) * (1.0 - smoothstep(0.15, 1.0, vUv.y));
            float a = horiz * vert * 0.055;
            gl_FragColor = vec4(vec3(1.0, 0.9, 0.72) * a, a);
          }
        `}),[]);return p.useEffect(()=>()=>o.dispose(),[o]),e.jsx("group",{children:[[-4.2,3.8,-5.8,-.35],[4.8,3.9,-6.4,-.28],[.8,4.2,-9.5,-.32]].map(([i,a,u,h],l)=>e.jsx("mesh",{position:[i,a,u],rotation:[0,.25,h],material:o,children:e.jsx("planeGeometry",{args:[2.4,9.5]})},`ray_${l}`))})},et=({seatCount:o,seatTransforms:i,hideLocalChair:a=!1})=>{const u=p.useMemo(()=>E("forest_floor",18,18),[]),h=p.useMemo(()=>E("aerial_grass_rock",1,1),[]),l=p.useMemo(()=>E("old_stone_wall_02",1,1),[]),t=p.useMemo(()=>Be(),[]),r=p.useMemo(()=>Ee(u,h,l),[u,h,l]);p.useEffect(()=>()=>{t.dispose(),r.dispose()},[t,r]);const c=de(),n=c.skipTier3Decor?2:3,m=p.useMemo(()=>{if(i&&i.length>0)return i;const f=Math.max(1,Math.min(4,o));return Array.from({length:f},(g,y)=>Ge(y,f,.745))},[o,i]),s=5.35,d=-1.55,x=_(s,d),v=p.useMemo(()=>E("bark_brown_01",1.2,1),[]),M=p.useMemo(()=>E("oak_veneer_01",1.6,.5),[]);return e.jsxs("group",{children:[e.jsx("hemisphereLight",{args:["#b8d6f2","#2a3628",.56]}),e.jsx(Ie,{}),!c.isPhone&&!c.useLightweightEnv&&n>=2&&e.jsx(ve,{position:[0,.008,0],frames:1,resolution:512,opacity:.42,scale:8,blur:1.8,far:2.2,color:"#16100a"}),c.useLightweightEnv&&e.jsxs("mesh",{scale:[-1,1,1],children:[e.jsx("sphereGeometry",{args:[72,16,12]}),e.jsx("meshBasicMaterial",{color:"#8cb2d1",side:_e})]}),e.jsx(ze,{}),e.jsx("mesh",{geometry:t,material:r,receiveShadow:!0}),e.jsx(He,{}),e.jsx(Ve,{}),c.grassCount>0&&e.jsx(Xe,{count:c.grassCount}),e.jsx(Ue,{woodSlug:"american_walnut_veneer",woodTint:"#8a5b38",baizeColor:"#145536",pedestalColor:"#382516",trimColor:"#be944b",hatchColor:"#0a311e"}),e.jsxs(p.Suspense,{fallback:null,children:[m.map((f,g)=>a&&g===0?null:e.jsx("group",{position:f.position,rotation:[0,f.rotationY,0],children:e.jsx(b,{slug:"painted_wooden_chair_01",position:[0,0,-.15],scale:[1,1.08,1],tintColor:"#7a5436"})},`dchair_${g}`)),e.jsxs("group",{position:[-.76,0,-.62],children:[e.jsx(b,{slug:"folding_wooden_stool"}),e.jsx(Z,{position:[-.08,.443,.04],fillLevel:"full",withSteam:!0}),e.jsx(Z,{position:[.09,.443,-.04],fillLevel:"three_quarter",withSteam:!0}),e.jsx(ue,{position:[0,.443,-.09],rotationY:.45})]})]}),n>=2&&e.jsxs(p.Suspense,{fallback:null,children:[e.jsxs("group",{position:[-2.95,.905,-2.62],children:[e.jsx(b,{slug:"vintage_oil_lamp",scale:.44,castShadow:!1}),e.jsxs("mesh",{position:[0,.14,0],children:[e.jsx("sphereGeometry",{args:[.016,8,8]}),e.jsx("meshBasicMaterial",{color:[3,1.9,.8],toneMapped:!1})]})]}),e.jsxs("group",{position:[s,x-.04,d],children:[e.jsx(b,{slug:"stone_fire_pit",scale:.96}),e.jsx(Ze,{})]}),e.jsxs("group",{position:[6.8,_(6.8,1.35)-.03,1.35],rotation:[0,-.35,0],children:[e.jsx(b,{slug:"wooden_picnic_table",scale:[.72,.98,.72]}),e.jsx(Z,{position:[-.18,.735,.14],fillLevel:"three_quarter",withSteam:!0}),e.jsx(Z,{position:[.16,.735,-.18],fillLevel:"half",withSteam:!1}),e.jsx(ue,{position:[.04,.735,.05],rotationY:.4})]}),e.jsxs("group",{position:[4.55,_(4.55,.25)-.03,.25],rotation:[0,.42,0],children:[[-.46,.46].map((f,g)=>e.jsxs("mesh",{position:[f,.2,0],rotation:[Math.PI/2,0,0],castShadow:!0,receiveShadow:!0,children:[e.jsx("cylinderGeometry",{args:[.14,.15,.36,12]}),e.jsx("meshStandardMaterial",{map:v.map,normalMap:v.normalMap,roughness:.94,color:"#6b4f39"})]},`blog_${g}`)),e.jsxs("mesh",{position:[0,.38,0],castShadow:!0,receiveShadow:!0,children:[e.jsx("boxGeometry",{args:[1.38,.075,.36]}),e.jsx("meshStandardMaterial",{map:M.map,normalMap:M.normalMap,roughness:.86,color:"#966c47"})]})]}),e.jsx(b,{slug:"wooden_bucket_01",position:[4.55,_(4.55,-.85)-.02,-.85]}),e.jsx(b,{slug:"tree_stump_01",position:[6.55,_(6.55,-2.05)-.06,-2.05],rotation:[0,.9,0],scale:.65}),e.jsx(b,{slug:"rock_moss_set_01",position:[-5.25,_(-5.25,-3.15)-.32,-3.15],rotation:[0,.8,0],scale:.62,castShadow:!1}),e.jsx(b,{slug:"rock_moss_set_01",position:[6.35,_(6.35,-3.95)-.32,-3.95],rotation:[0,2.4,0],scale:.68,castShadow:!1}),e.jsx(b,{slug:"rock_face_02",position:[-7.2,_(-7.2,-5)-.45,-5],rotation:[0,.75,0],scale:[.85,.65,.85],castShadow:!1}),e.jsx(b,{slug:"rock_face_01",position:[7.8,_(7.8,-5.8)-.55,-5.8],rotation:[0,-1.35,0],scale:[.48,.36,.46],castShadow:!1}),e.jsx(b,{slug:"dry_branches_medium_01",position:[3.25,I+.08,-3.65],rotation:[.08,.55,.05],scale:1.2,castShadow:!1}),e.jsx(b,{slug:"dry_branches_medium_01",position:[-3.75,I+.06,-3.45],rotation:[.06,-.82,.04],scale:1.25,castShadow:!1})]}),n>=3&&e.jsxs(p.Suspense,{fallback:null,children:[[[-3.95,-.5,1.25],[-3.65,1.9,1.1],[3.55,-.35,1.2],[5.15,-2.55,1.3],[3.65,2.75,1.15],[-4.35,-2.1,1.3],[4.55,-.95,1.12],[-5.2,.85,1.28],[4.65,1.95,1.18],[6.75,-.65,1.25]].map(([f,g,y],w)=>e.jsx(b,{slug:"fern_02",position:[f,_(f,g)-.03,g],rotation:[0,w*1.3,0],scale:y,castShadow:!1},`fern_${w}`)),[[-4.15,-3.25,2.4],[-3.55,-3.1,2.1],[4.25,-3.85,2.5],[5.15,-3.15,2.2],[-4.85,-.95,2.6],[3.25,-3.35,2.2]].map(([f,g,y],w)=>e.jsx(b,{slug:"shrub_03",position:[f,_(f,g)-.04,g],rotation:[0,w*1.1,0],scale:y,castShadow:!1},`reed_${w}`)),[[3.45,-2.05,4.4],[5.15,-1.25,4.2],[-3.85,.65,4.5]].map(([f,g,y],w)=>e.jsx(b,{slug:"shrub_sorrel_01",position:[f,_(f,g)-.02,g],rotation:[0,w*1.9,0],scale:y,castShadow:!1},`sh_${w}`)),[[3.85,-.65,1.5],[4.95,-.25,1.35],[-3.65,-1.25,1.4],[4.45,1.35,1.55],[5.6,.15,1.45]].map(([f,g,y],w)=>e.jsx(b,{slug:"flower_empodium",position:[f,_(f,g)-.02,g],rotation:[0,w*1.5,0],scale:y,castShadow:!1},`fl_${w}`)),e.jsx(Ye,{})]})]})};export{et as DogaEnvironment};
