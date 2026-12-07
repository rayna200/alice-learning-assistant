import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';

type ExpressionName = 'neutral' | 'question' | 'happy';

const EXPRESSIONS: { id: ExpressionName; label: string }[] = [
  { id: 'neutral', label: '标准' },
  { id: 'question', label: '疑问' },
  { id: 'happy', label: '开心' },
];

const EXPRESSION_WEIGHTS: Record<ExpressionName, Record<string, number>> = {
  neutral: { neutral: 1 },
  question: { surprised: 0.7, sad: 0.2, relaxed: 0.05 },
  happy: { happy: 0.45, relaxed: 0.15 },
};

export default function AliceViewer() {
  const mountRef = useRef<HTMLDivElement>(null);
  const vrmRef = useRef<VRM | null>(null);
  const expressionRef = useRef<ExpressionName>('neutral');
  const [status, setStatus] = useState('正在加载爱丽丝…');
  const [expression, setExpression] = useState<ExpressionName>('neutral');
  const [micNote, setMicNote] = useState('');

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let disposed = false;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xf5f1ea);

    const camera = new THREE.PerspectiveCamera(
      30,
      container.clientWidth / Math.max(container.clientHeight, 1),
      0.1,
      20,
    );
    camera.position.set(0, 1.5, 2.35);
    camera.lookAt(0, 1.25, 0);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(renderer.domElement);

    const hemi = new THREE.HemisphereLight(0xffffff, 0xbbb3a8, 1.6);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(1.5, 2.5, 3);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0xffe8d6, 0.7);
    fill.position.set(-2, 1.5, 1);
    scene.add(fill);

    const lookTarget = new THREE.Object3D();
    lookTarget.position.set(0, 1.35, 3);
    scene.add(lookTarget);

    const clock = new THREE.Clock();
    let blinkCountdown = 2 + Math.random() * 2;
    let blinkRemaining = 0;

    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    loader.load(
      '/assets/avatar.vrm',
      (gltf) => {
        if (disposed) return;
        const vrm = gltf.userData.vrm as VRM;
        vrmRef.current = vrm;

        VRMUtils.removeUnnecessaryVertices(gltf.scene);
        VRMUtils.combineSkeletons(gltf.scene);
        vrm.scene.traverse((obj) => {
          obj.frustumCulled = false;
        });
        scene.add(vrm.scene);

        const h = vrm.humanoid;
        h?.getNormalizedBoneNode('hips')?.rotation.set(0, 0.04, 0.02);
        h?.getNormalizedBoneNode('spine')?.rotation.set(0, -0.02, -0.015);
        h?.getNormalizedBoneNode('chest')?.rotation.set(0, 0, 0.01);
        h?.getNormalizedBoneNode('neck')?.rotation.set(0, -0.03, 0.01);
        h?.getNormalizedBoneNode('head')?.rotation.set(0, 0.02, 0.02);
        h?.getNormalizedBoneNode('leftUpperArm')?.rotation.set(0.12, 0.03, -1.18);
        h?.getNormalizedBoneNode('rightUpperArm')?.rotation.set(0.18, -0.03, 1.2);
        h?.getNormalizedBoneNode('leftLowerArm')?.rotation.set(0, 0, -0.3);
        h?.getNormalizedBoneNode('rightLowerArm')?.rotation.set(0, 0, 0.55);
        h?.getNormalizedBoneNode('leftUpperLeg')?.rotation.set(0.02, 0, 0.01);
        h?.getNormalizedBoneNode('rightUpperLeg')?.rotation.set(0.02, 0, -0.01);
        h?.getNormalizedBoneNode('leftLowerLeg')?.rotation.set(-0.02, 0, 0);
        h?.getNormalizedBoneNode('rightLowerLeg')?.rotation.set(-0.02, 0, 0);

        if (vrm.lookAt) vrm.lookAt.target = lookTarget;
        vrm.expressionManager?.setValue('neutral', 1);
        setStatus('爱丽丝在这儿');
      },
      undefined,
      (error) => {
        console.error(error);
        setStatus('VRM 加载失败，检查 public/assets/avatar.vrm');
      },
    );

    const onPointerMove = (event: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const y = -(((event.clientY - rect.top) / rect.height) * 2 - 1);
      lookTarget.position.set(x * 0.9, 1.35 + y * 0.35, 2.4);
    };
    window.addEventListener('pointermove', onPointerMove);

    renderer.setAnimationLoop(() => {
      const delta = Math.min(clock.getDelta(), 0.05);
      const t = clock.elapsedTime;
      const vrm = vrmRef.current;

      if (vrm) {
        const chest = vrm.humanoid?.getNormalizedBoneNode('chest');
        if (chest) chest.rotation.x = Math.sin(t * 1.2) * 0.012;

        const hips = vrm.humanoid?.getNormalizedBoneNode('hips');
        const head = vrm.humanoid?.getNormalizedBoneNode('head');
        const leftUpperArm = vrm.humanoid?.getNormalizedBoneNode('leftUpperArm');
        const rightUpperArm = vrm.humanoid?.getNormalizedBoneNode('rightUpperArm');

        vrm.scene.position.x = Math.sin(t * 0.55) * 0.008;
        if (hips) hips.rotation.z = 0.02 + Math.sin(t * 0.55) * 0.006;
        if (leftUpperArm) leftUpperArm.rotation.x = 0.12 + Math.sin(t * 0.9) * 0.015;
        if (rightUpperArm) rightUpperArm.rotation.x = 0.18 + Math.sin(t * 0.9 + 0.3) * 0.015;
        if (head) head.rotation.z = 0.02 + (expressionRef.current === 'question' ? 0.12 : 0) + Math.sin(t * 0.4) * 0.01;

        blinkCountdown -= delta;
        if (blinkCountdown <= 0 && blinkRemaining <= 0) {
          blinkRemaining = 0.14;
          blinkCountdown = 3 + Math.random() * 3;
        }

        let blink = 0;
        if (blinkRemaining > 0) {
          const progress = 1 - blinkRemaining / 0.14;
          blink = Math.sin(progress * Math.PI);
          blinkRemaining -= delta;
        }
        vrm.expressionManager?.setValue('blink', blink);
        vrm.update(delta);
      }

      renderer.render(scene, camera);
    });

    const onResize = () => {
      const w = container.clientWidth;
      const h = Math.max(container.clientHeight, 1);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    window.addEventListener('resize', onResize);

    return () => {
      disposed = true;
      renderer.setAnimationLoop(null);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('resize', onResize);
      vrmRef.current?.scene.removeFromParent();
      vrmRef.current = null;
      renderer.dispose();
      renderer.domElement.remove();
      scene.clear();
    };
  }, []);

  const applyExpression = (name: ExpressionName) => {
    const vrm = vrmRef.current;
    if (!vrm?.expressionManager) return;
    for (const key of ['neutral', 'happy', 'angry', 'sad', 'relaxed', 'surprised']) {
      vrm.expressionManager.setValue(key, 0);
    }
    for (const [key, value] of Object.entries(EXPRESSION_WEIGHTS[name])) {
      vrm.expressionManager.setValue(key, value);
    }
    expressionRef.current = name;
    setExpression(name);
  };

  return (
    <div className="stage" ref={mountRef}>
      <header className="brand">
        <p className="eyebrow">AI 学习搭子</p>
        <h1>爱丽丝</h1>
        <p className="status">{status}</p>
      </header>

      <div className="controls">
        {EXPRESSIONS.map((item) => (
          <button
            key={item.id}
            className={expression === item.id ? 'active' : ''}
            onClick={() => applyExpression(item.id)}
          >
            {item.label}
          </button>
        ))}
        <button
          className="mic"
          onClick={() => setMicNote(micNote ? '' : '语音链路下一步接入：点这里开始说话，再点一次结束。')}
        >
          点击说话
        </button>
      </div>

      {micNote && <p className="mic-note">{micNote}</p>}

      <footer className="credit">Avatar: 爱丽丝 by rayna · VRM 1.0</footer>
    </div>
  );
}
