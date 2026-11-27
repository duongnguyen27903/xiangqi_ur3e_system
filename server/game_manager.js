'use strict';

const crypto = require('crypto');
const Xiangqi = require('../public/js/xiangqi.js');
const { SimulatedRobotAdapter } = require('./robot_adapter');

const SIDES = new Set([Xiangqi.RED, Xiangqi.BLACK]);
const DIFFICULTIES = new Set(['easy', 'medium', 'hard']);
const AI_DEPTH = { easy: 1, medium: 2, hard: 3 };

class GameManager {
  constructor({ broadcast, sendToRole, getRobotClient, getCameraClient }) {
    this.broadcast = broadcast;
    this.sendToRole = sendToRole;
    this.getRobotClient = getRobotClient;
    this.getCameraClient = getCameraClient;

    this.robotSimulator = new SimulatedRobotAdapter({
      stepDelayMs: Number(process.env.ROBOT_SIM_STEP_MS || 550)
    });

    this.executionMode = 'simulation';
    this.cameraInputEnabled = true;
    this.humanSide = Xiangqi.RED;
    this.robotSide = Xiangqi.BLACK;
    this.firstTurn = Xiangqi.RED;
    this.difficulty = process.env.AI_DIFFICULTY || 'medium';

    this.pendingSimulationSync = null;
    this.pendingRobotMove = null;
    this.latestVisionBoard = null;
    this.latestVisionReceivedAt = 0;
    this.latestVisionSequence = null;
    this.cameraBaselineEstablished = false;
    this.hardwareArmed = false;
    this.state = this.makeInitialState();
  }

  makeInitialState(board = Xiangqi.INITIAL_BOARD) {
    return {
      board: Xiangqi.cloneBoard(board),
      positionSource: 'STANDARD',
      importedVisionSequence: null,
      currentTurn: this.firstTurn,
      gameStatus: this.firstTurn === this.humanSide ? 'HUMAN_TURN' : (this.executionMode === 'hardware' ? 'WAITING_FOR_HARDWARE_ARM' : 'ROBOT_THINKING'),
      robotStatus: this.executionMode === 'simulation' ? 'SIMULATOR_READY' : 'DISARMED',
      revision: 0,
      lastMove: null,
      moveHistory: [],
      winner: null,
      humanSide: this.humanSide,
      robotSide: this.robotSide,
      firstTurn: this.firstTurn,
      difficulty: this.difficulty,
      executionMode: this.executionMode,
      cameraInputEnabled: this.cameraInputEnabled,
      hardwareArmed: false,
      lastError: null
    };
  }

  snapshot() {
    return {
      type: 'BOARD_STATE',
      board: Xiangqi.cloneBoard(this.state.board),
      currentTurn: this.state.currentTurn,
      gameStatus: this.state.gameStatus,
      robotStatus: this.state.robotStatus,
      revision: this.state.revision,
      lastMove: this.state.lastMove,
      moveHistory: this.state.moveHistory.slice(-200),
      totalMoves: this.state.moveHistory.length,
      winner: this.state.winner,
      humanSide: this.humanSide,
      robotSide: this.robotSide,
      firstTurn: this.firstTurn,
      difficulty: this.difficulty,
      executionMode: this.executionMode,
      cameraInputEnabled: this.cameraInputEnabled,
      hardwareArmed: this.hardwareArmed,
      lastError: this.state.lastError,
      positionSource: this.state.positionSource || 'STANDARD',
      importedVisionSequence: this.state.importedVisionSequence ?? null,
      latestVisionKnownCells: this.latestVisionBoard ? Xiangqi.knownCellCount(this.latestVisionBoard) : 0,
      latestVisionSequence: this.latestVisionSequence
    };
  }

  emitState() { this.broadcast(this.snapshot()); }

  sideName(side) { return side === Xiangqi.RED ? 'Đỏ' : 'Đen'; }

  setExecutionMode(mode) {
    if (!['simulation', 'hardware'].includes(mode)) throw new Error('executionMode must be simulation or hardware');
    if (this.pendingRobotMove || this.pendingSimulationSync || ['ROBOT_MOVING', 'VERIFYING', 'SYNCING_BOARD'].includes(this.state.gameStatus)) {
      throw new Error('Không thể đổi chế độ khi còn robot task hoặc đồng bộ bàn cờ chưa hoàn tất');
    }
    if (mode === 'hardware' && !this.getRobotClient()) throw new Error('Chưa có ROBOT_CLIENT kết nối.');
    if (mode === 'hardware' && !this.getCameraClient()) throw new Error('Chưa có CAMERA_CLIENT kết nối.');

    this.executionMode = mode;
    this.hardwareArmed = false;
    this.state.executionMode = mode;
    this.state.hardwareArmed = false;
    this.state.robotStatus = mode === 'simulation' ? 'SIMULATOR_READY' : 'DISARMED';
    this.state.gameStatus = this.state.currentTurn === this.humanSide
      ? 'HUMAN_TURN'
      : (mode === 'simulation' ? 'ROBOT_THINKING' : 'WAITING_FOR_HARDWARE_ARM');
    this.state.lastError = null;

    this.broadcast({ type: 'EXECUTION_MODE_CHANGED', executionMode: mode, hardwareArmed: false });
    this.emitState();
    if (mode === 'simulation' && this.state.currentTurn === this.robotSide) this.startRobotTurn();
  }

  setCameraInputEnabled(enabled) {
    if (this.executionMode !== 'simulation') throw new Error('Camera input toggle chỉ áp dụng ở Simulation; Hardware luôn dùng camera.');
    if (this.pendingRobotMove || ['ROBOT_MOVING', 'ROBOT_THINKING', 'VERIFYING'].includes(this.state.gameStatus)) {
      throw new Error('Không thể đổi nguồn nhập khi robot đang thực hiện lượt.');
    }

    this.cameraInputEnabled = enabled === true;
    this.state.lastError = null;

    if (!this.cameraInputEnabled) {
      this.pendingSimulationSync = null;
      this.state.gameStatus = this.state.currentTurn === this.humanSide ? 'HUMAN_TURN' : 'ROBOT_THINKING';
      this.state.robotStatus = 'SIMULATOR_READY';
      this.broadcast({ type: 'SIMULATION_SYNC_SKIPPED', message: 'Đã tắt camera input; dashboard sẽ điều khiển bàn cờ mô phỏng.' });
      this.broadcast({ type: 'CAMERA_INPUT_CHANGED', enabled: false });
      this.emitState();
      if (this.state.currentTurn === this.robotSide) this.startRobotTurn();
      return;
    }

    const camera = this.getCameraClient();
    if (camera) {
      this.cameraBaselineEstablished = false;
      this.pendingSimulationSync = {
        expectedBoard: Xiangqi.cloneBoard(this.state.board),
        reason: 'CAMERA_INPUT_ENABLED'
      };
      this.state.gameStatus = 'SYNCING_BOARD';
      this.state.robotStatus = 'WAITING_FOR_BOARD_SYNC';
      this.broadcast({ type: 'SIMULATION_SYNC_REQUIRED', reason: 'CAMERA_INPUT_ENABLED', message: 'Đưa bàn cờ vật lý về đúng trạng thái đang hiển thị trên dashboard để bắt đầu nhận diện.' });
    } else {
      this.cameraBaselineEstablished = false;
      this.pendingSimulationSync = null;
      this.state.gameStatus = this.state.currentTurn === this.humanSide ? 'HUMAN_TURN' : 'ROBOT_THINKING';
      this.state.robotStatus = 'SIMULATOR_READY';
    }
    this.broadcast({ type: 'CAMERA_INPUT_CHANGED', enabled: true });
    this.emitState();
    if (!camera && this.state.currentTurn === this.robotSide) this.startRobotTurn();
  }

  armHardware(approved) {
    if (this.executionMode !== 'hardware') throw new Error('Chỉ có thể ARM ở chế độ Hardware.');
    if (approved !== true) throw new Error('Cần xác nhận khu vực làm việc đã an toàn.');
    if (!this.getRobotClient()) throw new Error('Robot client chưa kết nối.');
    if (!this.getCameraClient()) throw new Error('Camera client chưa kết nối; Hardware cần camera để xác minh nước đi.');
    if (!Xiangqi.boardMatchesObservation(this.state.board, this.latestVisionBoard)) {
      throw new Error('Không thể ARM: snapshot camera chưa khớp bàn cờ trên dashboard. Hãy đồng bộ bàn vật lý trước.');
    }

    this.cameraBaselineEstablished = true;
    this.hardwareArmed = true;
    this.state.hardwareArmed = true;
    this.state.robotStatus = 'READY';
    this.broadcast({ type: 'HARDWARE_ARMED', hardwareArmed: true });
    if (this.state.currentTurn === this.robotSide) {
      this.state.gameStatus = 'ROBOT_THINKING';
      this.emitState();
      this.startRobotTurn();
    } else {
      this.state.gameStatus = 'HUMAN_TURN';
      this.emitState();
    }
  }

  disarmHardware() {
    if (this.executionMode === 'hardware' && ['ROBOT_MOVING', 'VERIFYING'].includes(this.state.gameStatus)) {
      throw new Error('Robot đang trong task. Dùng nút Emergency Stop vật lý; DISARM không phải lệnh dừng chuyển động.');
    }
    this.hardwareArmed = false;
    this.state.hardwareArmed = false;
    if (this.executionMode === 'hardware') {
      this.state.robotStatus = 'DISARMED';
      if (this.state.currentTurn === this.robotSide) this.state.gameStatus = 'WAITING_FOR_HARDWARE_ARM';
    }
    this.broadcast({ type: 'HARDWARE_ARMED', hardwareArmed: false });
    this.emitState();
  }

  handleHardwareClientDisconnect(role) {
    if (role === 'camera') this.cameraBaselineEstablished = false;
    if (this.executionMode !== 'hardware') {
      if (role === 'camera' && this.pendingSimulationSync) {
        this.pendingSimulationSync = null;
        this.state.gameStatus = this.state.currentTurn === this.humanSide ? 'HUMAN_TURN' : 'ROBOT_THINKING';
        this.state.robotStatus = 'SIMULATOR_READY';
        this.broadcast({ type: 'SIMULATION_CAMERA_DISCONNECTED', message: 'Camera mất kết nối trong lúc đồng bộ. Có thể tắt Camera input để chơi bằng dashboard.' });
        this.emitState();
        if (this.state.currentTurn === this.robotSide) this.startRobotTurn();
      }
      return;
    }

    this.hardwareArmed = false;
    this.state.hardwareArmed = false;
    this.state.robotStatus = 'DISARMED';
    if (this.pendingRobotMove && (role === 'robot' || role === 'camera')) {
      this.state.gameStatus = 'ERROR';
      this.state.lastError = `${role.toUpperCase()}_CLIENT_DISCONNECTED_DURING_TASK`;
    } else if (role === 'camera') {
      this.state.gameStatus = 'WAITING_FOR_CAMERA';
    }
    this.broadcast({ type: 'HARDWARE_ARMED', hardwareArmed: false });
    this.emitState();
  }

  reset(options = {}) {
    if (['ROBOT_MOVING', 'VERIFYING'].includes(this.state.gameStatus)) {
      throw new Error('Không thể reset khi robot đang hoạt động hoặc chờ xác minh.');
    }
    if (this.pendingRobotMove) throw new Error('Vẫn còn robot task chưa kết thúc.');
    if (this.executionMode === 'hardware' && !Xiangqi.boardMatchesObservation(Xiangqi.INITIAL_BOARD, this.latestVisionBoard)) {
      throw new Error('Hardware reset chỉ được phép khi camera xác nhận bàn cờ vật lý đã trở về trạng thái ban đầu.');
    }

    if (options.humanSide !== undefined) {
      if (!SIDES.has(options.humanSide)) throw new Error('humanSide phải là r hoặc b');
      this.humanSide = options.humanSide;
    }
    if (options.firstTurn !== undefined) {
      if (!SIDES.has(options.firstTurn)) throw new Error('firstTurn phải là r hoặc b');
      this.firstTurn = options.firstTurn;
    }
    if (options.difficulty !== undefined) {
      if (!DIFFICULTIES.has(options.difficulty)) throw new Error('difficulty phải là easy, medium hoặc hard');
      this.difficulty = options.difficulty;
    }
    this.robotSide = Xiangqi.otherSide(this.humanSide);
    this.latestVisionBoard = null;
    this.latestVisionReceivedAt = 0;
    this.latestVisionSequence = null;
    this.cameraBaselineEstablished = false;
    this.pendingRobotMove = null;
    this.pendingSimulationSync = null;
    this.hardwareArmed = false;
    this.state = this.makeInitialState();

    if (this.executionMode === 'hardware') {
      this.state.robotStatus = 'DISARMED';
      this.state.gameStatus = this.firstTurn === this.humanSide ? 'HUMAN_TURN' : 'WAITING_FOR_HARDWARE_ARM';
    } else if (this.cameraInputEnabled && this.getCameraClient()) {
      this.pendingSimulationSync = { expectedBoard: Xiangqi.cloneBoard(this.state.board), reason: 'NEW_GAME' };
      this.state.gameStatus = 'SYNCING_BOARD';
      this.state.robotStatus = 'WAITING_FOR_BOARD_SYNC';
      this.broadcast({ type: 'SIMULATION_SYNC_REQUIRED', reason: 'NEW_GAME', message: 'Ván mới: camera cần xác nhận bàn vật lý ở đúng vị trí ban đầu trước khi bắt đầu.' });
    }

    this.broadcast({
      type: 'GAME_SETTINGS', humanSide: this.humanSide, robotSide: this.robotSide,
      firstTurn: this.firstTurn, difficulty: this.difficulty
    });
    this.emitState();

    if (this.executionMode === 'simulation' && !this.pendingSimulationSync && this.state.currentTurn === this.robotSide) {
      this.startRobotTurn();
    }
  }

  startFromCamera(options = {}) {
    if (this.pendingRobotMove || ['ROBOT_MOVING', 'VERIFYING'].includes(this.state.gameStatus)) {
      throw new Error('Không thể bắt đầu thế cờ mới khi robot đang thực hiện hoặc xác minh task.');
    }
    if (!this.getCameraClient()) {
      throw new Error('Camera chưa kết nối. Hãy chạy app.py và chờ camera gửi snapshot ổn định.');
    }
    if (!this.latestVisionBoard || !this.latestVisionReceivedAt) {
      throw new Error('Chưa nhận được snapshot camera. Hãy bật iVCam và chờ nhận diện bàn cờ.');
    }
    const ageMs = Date.now() - this.latestVisionReceivedAt;
    const maxAgeMs = Number(process.env.CAMERA_SNAPSHOT_MAX_AGE_MS || 12000);
    if (ageMs > maxAgeMs) {
      throw new Error(`Snapshot camera đã cũ (${Math.round(ageMs / 1000)} giây). Hãy chờ snapshot mới rồi thử lại.`);
    }

    const knownCells = Xiangqi.knownCellCount(this.latestVisionBoard);
    if (knownCells !== Xiangqi.ROWS * Xiangqi.COLS || !Xiangqi.isValidBoard(this.latestVisionBoard)) {
      throw new Error(`Không thể khởi tạo từ bàn camera: mới nhận diện rõ ${knownCells}/90 ô. Cần nhận diện đủ 90 ô, không còn UNKNOWN, trước khi bắt đầu.`);
    }

    const humanSide = options.humanSide ?? this.humanSide;
    const firstTurn = options.firstTurn ?? this.firstTurn;
    const difficulty = options.difficulty ?? this.difficulty;
    if (!SIDES.has(humanSide)) throw new Error('humanSide phải là r hoặc b');
    if (!SIDES.has(firstTurn)) throw new Error('firstTurn phải là r hoặc b (bên đang tới lượt đi)');
    if (!DIFFICULTIES.has(difficulty)) throw new Error('difficulty phải là easy, medium hoặc hard');

    const importedBoard = Xiangqi.cloneBoard(this.latestVisionBoard);
    const validation = Xiangqi.validateStartingPosition(importedBoard, firstTurn);
    if (!validation.valid) throw new Error(`Thế cờ camera không hợp lệ: ${validation.message}`);

    // Apply all settings only after the camera position has passed validation.
    this.humanSide = humanSide;
    this.robotSide = Xiangqi.otherSide(humanSide);
    this.firstTurn = firstTurn;
    this.difficulty = difficulty;
    this.cameraInputEnabled = true;
    this.pendingSimulationSync = null;
    this.pendingRobotMove = null;
    this.cameraBaselineEstablished = true;
    this.hardwareArmed = false;

    this.state = this.makeInitialState(importedBoard);
    this.state.positionSource = 'CAMERA';
    this.state.importedVisionSequence = this.latestVisionSequence;
    this.state.currentTurn = firstTurn;
    this.state.gameStatus = firstTurn === humanSide
      ? 'HUMAN_TURN'
      : (this.executionMode === 'hardware' ? 'WAITING_FOR_HARDWARE_ARM' : 'ROBOT_THINKING');
    this.state.robotStatus = this.executionMode === 'simulation' ? 'SIMULATOR_READY' : 'DISARMED';
    this.state.cameraInputEnabled = true;
    this.state.hardwareArmed = false;

    this.broadcast({
      type: 'GAME_STARTED_FROM_CAMERA',
      sequence: this.latestVisionSequence,
      knownCells,
      humanSide,
      robotSide: this.robotSide,
      firstTurn,
      difficulty,
      legalMoveCount: validation.legalMoveCount,
      terminal: validation.terminal === true,
      message: 'Đã lấy thế cờ hiện tại từ camera làm vị trí bắt đầu. Lịch sử trước thời điểm nhập thế cờ không có trong dữ liệu camera.'
    });
    this.broadcast({
      type: 'GAME_SETTINGS', humanSide, robotSide: this.robotSide,
      firstTurn, difficulty
    });
    this.emitState();

    if (validation.terminal) {
      this.finishGame(validation.winner);
      return;
    }

    if (this.executionMode === 'simulation' && firstTurn === this.robotSide) {
      this.startRobotTurn();
    }
  }

  handleVisionSnapshot(board, metadata = {}) {
    if (!Xiangqi.isValidObservedBoard(board) || Xiangqi.knownCellCount(board) < 72) {
      this.broadcast({ type: 'VISION_REJECTED', reason: 'INSUFFICIENT_OR_INVALID_BOARD', sequence: metadata.sequence ?? null, knownCells: Xiangqi.knownCellCount(board) });
      return;
    }
    this.latestVisionBoard = Xiangqi.cloneBoard(board);
    this.latestVisionReceivedAt = Date.now();
    this.latestVisionSequence = metadata.sequence ?? null;
    this.broadcast({
      type: 'VISION_PREVIEW', board,
      sequence: metadata.sequence ?? null,
      timestamp: metadata.timestamp ?? Date.now(),
      stable: metadata.stable === true,
      knownCells: Xiangqi.knownCellCount(board),
      source: 'camera'
    });

    if (this.executionMode === 'hardware') {
      this.handleHardwareVision(board);
      return;
    }
    if (this.cameraInputEnabled) this.handleSimulationVision(board);
  }

  handleSimulationVision(observedBoard) {
    if (this.pendingSimulationSync) {
      const pendingMatches = this.pendingSimulationSync.move
        ? Xiangqi.boardMatchesMoveObservation(this.pendingSimulationSync.expectedBoard, observedBoard, this.pendingSimulationSync.move)
        : Xiangqi.boardMatchesObservation(this.pendingSimulationSync.expectedBoard, observedBoard);
      if (pendingMatches) {
        const reason = this.pendingSimulationSync.reason;
        this.pendingSimulationSync = null;
        this.cameraBaselineEstablished = true;
        this.state.lastError = null;
        this.broadcast({ type: 'SIMULATION_BOARD_SYNCED', reason, message: 'Camera xác nhận bàn vật lý khớp bàn mô phỏng.' });
        if (this.state.currentTurn === this.robotSide) {
          this.state.gameStatus = 'ROBOT_THINKING';
          this.state.robotStatus = 'SIMULATOR_READY';
          this.emitState();
          this.startRobotTurn();
        } else {
          this.state.gameStatus = 'HUMAN_TURN';
          this.state.robotStatus = 'SIMULATOR_READY';
          this.emitState();
        }
      } else {
        this.broadcast({ type: 'SIMULATION_SYNC_PENDING', message: 'Bàn thật chưa khớp bàn mô phỏng. Hãy kiểm tra hướng bàn cờ, quân bị ăn và vị trí các quân.' });
      }
      return;
    }

    if (!this.cameraBaselineEstablished) {
      if (Xiangqi.boardMatchesObservation(this.state.board, observedBoard)) {
        this.cameraBaselineEstablished = true;
        if (this.state.currentTurn === this.robotSide && this.state.gameStatus !== 'ROBOT_MOVING') {
          this.state.gameStatus = 'ROBOT_THINKING';
          this.emitState();
          this.startRobotTurn();
        }
      } else {
        this.pendingSimulationSync = { expectedBoard: Xiangqi.cloneBoard(this.state.board), reason: 'CAMERA_CONNECTED' };
        this.state.gameStatus = 'SYNCING_BOARD';
        this.state.robotStatus = 'WAITING_FOR_BOARD_SYNC';
        this.broadcast({ type: 'SIMULATION_SYNC_REQUIRED', reason: 'CAMERA_CONNECTED', message: 'Snapshot đầu tiên chưa khớp bàn mô phỏng. Hãy đồng bộ bàn vật lý hoặc bắt đầu ván mới sau khi xếp bàn đúng.' });
        this.emitState();
      }
      return;
    }

    if (this.state.gameStatus !== 'HUMAN_TURN' || this.state.currentTurn !== this.humanSide) return;
    if (Xiangqi.boardMatchesObservation(this.state.board, observedBoard)) return;

    const inferred = Xiangqi.inferSingleMoveObserved(this.state.board, observedBoard, this.humanSide);
    if (inferred.status !== 'MATCH') {
      this.broadcast({
        type: 'VISION_MOVE_REJECTED', reason: inferred.status,
        candidateCount: inferred.candidates.length, knownCells: inferred.knownCells ?? Xiangqi.knownCellCount(observedBoard),
        message: inferred.status === 'AMBIGUOUS'
          ? 'Có nhiều nước đi phù hợp; tăng độ ổn định nhận diện hoặc kiểm tra các ô đang bị khuất.'
          : inferred.status === 'INSUFFICIENT_OBSERVATIONS'
            ? 'Chưa đủ ô được nhận diện rõ. Giữ camera thấy trọn bàn cờ và chờ thêm frame ổn định.'
            : 'Snapshot không khớp một nước đi hợp lệ. Kiểm tra hướng bàn cờ và nhãn quân.'
      });
      return;
    }
    this.commitHumanMove(inferred.move, 'camera-simulation');
  }

  handleHardwareVision(observedBoard) {
    const pending = this.pendingRobotMove;
    if (pending) {
      if (Xiangqi.boardMatchesMoveObservation(pending.expectedBoard, observedBoard, pending.move)) {
        pending.cameraVerified = true;
        this.broadcast({ type: 'ROBOT_BOARD_VERIFIED', taskId: pending.taskId });
        if (pending.robotDone) this.commitRobotMove();
      }
      // Intermediate board states (piece lifted, captured piece removed, hand/gripper occlusion) are ignored.
      return;
    }

    if (!this.cameraBaselineEstablished) {
      if (Xiangqi.boardMatchesObservation(this.state.board, observedBoard)) {
        this.cameraBaselineEstablished = true;
        this.state.gameStatus = this.state.currentTurn === this.humanSide
          ? 'HUMAN_TURN'
          : (this.hardwareArmed ? 'ROBOT_THINKING' : 'WAITING_FOR_HARDWARE_ARM');
        this.state.robotStatus = this.hardwareArmed ? 'READY' : 'DISARMED';
        this.broadcast({ type: 'HARDWARE_BOARD_READY', message: 'Camera đã xác nhận trạng thái bàn cờ.' });
        this.emitState();
        if (this.state.currentTurn === this.robotSide && this.hardwareArmed) this.startRobotTurn();
      } else {
        this.broadcast({ type: 'HARDWARE_BOARD_MISMATCH', message: 'Bàn cờ camera chưa khớp trạng thái server. Cần đồng bộ trước khi ARM.' });
      }
      return;
    }

    if (this.state.gameStatus !== 'HUMAN_TURN' || this.state.currentTurn !== this.humanSide) return;
    if (!this.hardwareArmed || !this.getRobotClient()) {
      this.broadcast({ type: 'VISION_MOVE_REJECTED', reason: 'HARDWARE_NOT_READY', message: 'Hardware chưa ARM hoặc robot client chưa sẵn sàng.' });
      return;
    }
    if (Xiangqi.boardMatchesObservation(this.state.board, observedBoard)) return;

    const inferred = Xiangqi.inferSingleMoveObserved(this.state.board, observedBoard, this.humanSide);
    if (inferred.status !== 'MATCH') {
      this.broadcast({
        type: 'VISION_MOVE_REJECTED', reason: inferred.status,
        candidateCount: inferred.candidates.length,
        knownCells: inferred.knownCells ?? Xiangqi.knownCellCount(observedBoard),
        message: inferred.status === 'AMBIGUOUS'
          ? 'Có nhiều nước đi hợp lệ phù hợp với snapshot camera.'
          : inferred.status === 'INSUFFICIENT_OBSERVATIONS'
            ? 'Không đủ ô nhận diện rõ để xác nhận nước đi.'
            : 'Snapshot không tương ứng với một nước đi hợp lệ.'
      });
      return;
    }
    this.commitHumanMove(inferred.move, 'camera');
  }

  handleDashboardMove(from, to) {
    if (this.executionMode !== 'simulation') throw new Error('Dashboard move chỉ dùng trong Simulation; Hardware nhận nước đi từ camera.');
    if (this.cameraInputEnabled && this.getCameraClient()) throw new Error('Camera input đang bật. Hãy di chuyển quân trên bàn thật hoặc tắt Camera input.');
    if (this.pendingSimulationSync) throw new Error('Hãy đồng bộ bàn cờ vật lý với bàn mô phỏng trước khi đi tiếp.');
    if (this.state.gameStatus !== 'HUMAN_TURN' || this.state.currentTurn !== this.humanSide) throw new Error('Chưa đến lượt người chơi.');
    this.validateCoordinates(from, to);
    const selectedPiece = this.state.board[from.r][from.c];
    if (!selectedPiece || selectedPiece[0] !== this.humanSide) throw new Error('Ô nguồn không có quân thuộc phe người chơi.');
    const allowed = Xiangqi.legalMovesForPiece(this.state.board, from.r, from.c);
    if (!allowed.some(m => m.r === to.r && m.c === to.c)) throw new Error('Nước đi không hợp lệ.');
    this.commitHumanMove({ from, to }, 'dashboard');
  }

  validateCoordinates(from, to) {
    for (const p of [from, to]) {
      if (!p || !Number.isInteger(p.r) || !Number.isInteger(p.c) || p.r < 0 || p.r >= 10 || p.c < 0 || p.c >= 9) {
        throw new Error('Tọa độ from/to không hợp lệ.');
      }
    }
    if (from.r === to.r && from.c === to.c) throw new Error('Ô nguồn và ô đích phải khác nhau.');
  }

  commitHumanMove(move, source) {
    const piece = this.state.board[move.from.r][move.from.c];
    const captured = this.state.board[move.to.r][move.to.c];
    this.state.board = Xiangqi.applyMove(this.state.board, move.from, move.to);
    this.state.lastMove = { from: move.from, to: move.to, piece, captured, by: 'HUMAN' };
    this.state.moveHistory.push({ ...this.state.lastMove, revision: this.state.revision + 1, source, timestamp: Date.now() });
    this.state.currentTurn = this.robotSide;
    this.state.revision += 1;
    this.state.lastError = null;

    if (Xiangqi.allLegalMoves(this.state.board, this.robotSide).length === 0) {
      this.state.gameStatus = 'FINISHED';
      this.state.winner = this.humanSide;
      this.broadcast({ type: 'GAME_OVER', winner: this.humanSide });
      this.emitState();
      return;
    }

    this.state.gameStatus = this.executionMode === 'hardware' && !this.hardwareArmed ? 'WAITING_FOR_HARDWARE_ARM' : 'ROBOT_THINKING';
    this.emitState();
    if (this.executionMode === 'simulation' || this.hardwareArmed) this.startRobotTurn();
  }

  chooseRobotMove() {
    if (this.difficulty === 'easy') {
      // Easy: evaluate one ply, then randomize among a small set of good moves.
      const ranked = Xiangqi.allLegalMoves(this.state.board, this.robotSide).map(move => {
        const next = Xiangqi.applyMove(this.state.board, move.from, move.to);
        const score = Xiangqi.evaluate(next) * (this.robotSide === Xiangqi.RED ? 1 : -1);
        return { move, score };
      }).sort((a, b) => b.score - a.score);
      if (!ranked.length) return null;
      const pool = ranked.slice(0, Math.min(6, ranked.length));
      return pool[Math.floor(Math.random() * pool.length)].move;
    }
    return Xiangqi.bestMove(this.state.board, this.robotSide, AI_DEPTH[this.difficulty] || 2);
  }

  async startRobotTurn() {
    if (this.state.currentTurn !== this.robotSide || this.state.gameStatus === 'FINISHED' || this.pendingRobotMove) return;
    if (this.executionMode === 'hardware' && !this.hardwareArmed) {
      this.state.gameStatus = 'WAITING_FOR_HARDWARE_ARM';
      this.state.robotStatus = 'DISARMED';
      this.emitState();
      return;
    }

    this.state.gameStatus = 'ROBOT_THINKING';
    this.state.robotStatus = this.executionMode === 'simulation' ? 'SIMULATOR_READY' : 'PLANNING';
    this.emitState();

    const move = this.chooseRobotMove();
    if (!move) {
      this.finishGame(this.humanSide);
      return;
    }

    const piece = this.state.board[move.from.r][move.from.c];
    const captured = this.state.board[move.to.r][move.to.c];
    const expectedBoard = Xiangqi.applyMove(this.state.board, move.from, move.to);
    const taskId = `robot_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const command = {
      type: 'ROBOT_EXECUTE_MOVE', taskId,
      revision: this.state.revision,
      side: this.robotSide,
      difficulty: this.difficulty,
      from: move.from, to: move.to,
      piece, capturedPiece: captured,
      expectedBoard,
      operation: captured ? 'CAPTURE_AND_MOVE' : 'PICK_AND_PLACE'
    };
    this.pendingRobotMove = { taskId, move, piece, captured, expectedBoard, robotDone: false, cameraVerified: false, command };
    this.state.gameStatus = 'ROBOT_MOVING';
    this.state.robotStatus = 'EXECUTING';
    this.broadcast({ type: 'ROBOT_TASK_STARTED', taskId, from: move.from, to: move.to, piece, capturedPiece: captured, side: this.robotSide, operation: command.operation });
    this.emitState();

    if (this.executionMode === 'simulation') {
      try {
        await this.robotSimulator.executeMove(command, progress => {
          if (!this.pendingRobotMove || this.pendingRobotMove.taskId !== taskId) return;
          this.state.robotStatus = progress.phase;
          this.broadcast({ type: 'ROBOT_STATUS', taskId, ...progress });
          this.emitState();
        });
        if (!this.pendingRobotMove || this.pendingRobotMove.taskId !== taskId) return;
        this.pendingRobotMove.robotDone = true;
        this.broadcast({ type: 'ROBOT_EXECUTION_DONE', taskId, status: 'SUCCESS', simulated: true });
        this.commitRobotMove();
      } catch (error) {
        this.failRobotMove(taskId, error.message);
      }
      return;
    }

    const robot = this.getRobotClient();
    if (!robot || robot.readyState !== 1) {
      this.failRobotMove(taskId, 'ROBOT_CLIENT_DISCONNECTED');
      return;
    }
    robot.send(JSON.stringify(command));
    this.state.robotStatus = 'COMMAND_SENT';
    this.broadcast({ type: 'ROBOT_STATUS', taskId, phase: 'COMMAND_SENT', message: 'Đã gửi lệnh tới robot client.' });
    this.emitState();
  }

  handleRobotStatus(data) {
    if (!this.pendingRobotMove || data.taskId !== this.pendingRobotMove.taskId) return;
    this.state.robotStatus = data.status || data.phase || 'EXECUTING';
    this.broadcast({ type: 'ROBOT_STATUS', ...data });
    this.emitState();
  }

  handleRobotDone(data) {
    if (!this.pendingRobotMove || data.taskId !== this.pendingRobotMove.taskId) return;
    if (data.status !== 'SUCCESS') {
      this.failRobotMove(data.taskId, data.message || 'ROBOT_EXECUTION_FAILED');
      return;
    }
    this.pendingRobotMove.robotDone = true;
    this.state.gameStatus = 'VERIFYING';
    this.state.robotStatus = 'WAITING_CAMERA_VERIFICATION';
    this.broadcast({ type: 'ROBOT_EXECUTION_DONE', taskId: data.taskId, status: 'SUCCESS', simulated: false });
    this.emitState();
    if (this.pendingRobotMove.cameraVerified) this.commitRobotMove();
  }

  commitRobotMove() {
    const pending = this.pendingRobotMove;
    if (!pending) return;
    if (this.executionMode === 'hardware' && !(pending.robotDone && pending.cameraVerified)) return;

    this.state.board = Xiangqi.cloneBoard(pending.expectedBoard);
    this.state.lastMove = { from: pending.move.from, to: pending.move.to, piece: pending.piece, captured: pending.captured, by: 'ROBOT' };
    this.state.moveHistory.push({ ...this.state.lastMove, revision: this.state.revision + 1, source: this.executionMode, timestamp: Date.now() });
    this.state.revision += 1;
    this.pendingRobotMove = null;
    this.state.currentTurn = this.humanSide;
    this.state.lastError = null;

    // Xiangqi: the side with no legal reply loses. Winner is always the side
    // opposite currentTurn; keep wire values lowercase ('r'/'b') everywhere.
    if (Xiangqi.allLegalMoves(this.state.board, this.humanSide).length === 0) {
      this.finishGame(this.robotSide);
      return;
    }

    const cameraSyncEnabled = this.executionMode === 'simulation' && this.cameraInputEnabled && !!this.getCameraClient();
    const alreadyPhysicallyMirrored = cameraSyncEnabled && Xiangqi.boardMatchesMoveObservation(this.state.board, this.latestVisionBoard, this.state.lastMove);
    const waitForPhysicalMirror = cameraSyncEnabled && !alreadyPhysicallyMirrored;
    this.state.robotStatus = waitForPhysicalMirror ? 'WAITING_FOR_BOARD_SYNC' : (this.executionMode === 'simulation' ? 'SIMULATOR_READY' : 'READY');
    this.state.gameStatus = waitForPhysicalMirror ? 'SYNCING_BOARD' : 'HUMAN_TURN';
    if (waitForPhysicalMirror) {
      this.pendingSimulationSync = { expectedBoard: Xiangqi.cloneBoard(this.state.board), move: this.state.lastMove, reason: 'ROBOT_MOVE' };
      this.broadcast({
        type: 'SIMULATION_SYNC_REQUIRED', taskId: pending.taskId, move: this.state.lastMove,
        message: pending.captured
          ? 'Robot ảo vừa ăn quân. Lấy quân bị ăn ra khỏi bàn và di chuyển quân robot đến ô đích trên bàn thật để camera đồng bộ.'
          : 'Robot ảo đã đi xong. Di chuyển quân robot tương ứng trên bàn thật để camera đồng bộ.'
      });
    } else if (cameraSyncEnabled) {
      this.broadcast({ type: 'SIMULATION_BOARD_SYNCED', message: 'Camera đã xác nhận bàn thật khớp với nước đi robot ảo.' });
    }
    this.broadcast({ type: 'ROBOT_MOVE_COMMITTED', lastMove: this.state.lastMove, revision: this.state.revision, awaitingPhysicalSync: waitForPhysicalMirror });
    this.emitState();
  }

  failRobotMove(taskId, reason) {
    this.state.gameStatus = 'ERROR';
    this.state.robotStatus = 'ERROR';
    this.state.lastError = String(reason || 'ROBOT_ERROR');
    this.broadcast({ type: 'ROBOT_EXECUTION_FAILED', taskId, reason: this.state.lastError });
    this.emitState();
  }

  finishGame(winner) {
    const normalizedWinner = winner === 'RED' ? Xiangqi.RED : winner === 'BLACK' ? Xiangqi.BLACK : winner;
    if (!SIDES.has(normalizedWinner)) throw new Error(`Invalid winner side: ${winner}`);
    this.pendingSimulationSync = null;
    this.state.gameStatus = 'FINISHED';
    this.state.winner = normalizedWinner;
    this.state.lastError = null;
    this.broadcast({ type: 'GAME_OVER', winner: normalizedWinner });
    this.emitState();
  }

  recoverToHumanTurn() {
    if (this.pendingRobotMove) throw new Error('Không thể tiếp tục khi còn robot task chưa được xác nhận. Kiểm tra bàn cờ và reset nếu cần.');
    this.state.gameStatus = this.state.currentTurn === this.humanSide
      ? 'HUMAN_TURN'
      : (this.executionMode === 'hardware' && !this.hardwareArmed ? 'WAITING_FOR_HARDWARE_ARM' : 'ROBOT_THINKING');
    this.state.robotStatus = this.executionMode === 'simulation' ? 'SIMULATOR_READY' : (this.hardwareArmed ? 'READY' : 'DISARMED');
    this.state.lastError = null;
    this.emitState();
    if (this.executionMode === 'simulation' && this.state.currentTurn === this.robotSide) this.startRobotTurn();
  }
}

module.exports = { GameManager };
