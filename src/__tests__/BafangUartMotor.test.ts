import BafangUartMotor from '../device/high-level/BafangUartMotor';
import {
    AssistLevel,
    PedalType,
    SpeedmeterType,
    ThrottleMode,
    checkInfo,
} from '../types/BafangUartMotorTypes';
import { openPort, writeToPort } from '../device/serial/serial-port';

jest.mock('electron-log/renderer', () => ({
    __esModule: true,
    default: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock('../i18n/i18n', () => ({
    __esModule: true,
    default: {
        t: (key: string) => key,
    },
}));

jest.mock('../device/serial/serial-port', () => ({
    openPort: jest.fn(),
    writeToPort: jest.fn(() => Promise.resolve()),
    closePort: jest.fn(),
}));

const mockedOpenPort = openPort as jest.MockedFunction<typeof openPort>;
const mockedWriteToPort = writeToPort as jest.MockedFunction<
    typeof writeToPort
>;

// Real frames captured from a BBS02 (HZXT SZZ9, CRR2093624E010022.3):
// 0x51..0x54 use variant checksum (code + sum(data) + 2) & 0xff;
// 0x50 uses standard checksum (code + len + sum(data)) & 0xff.
const FRAME_51_HEX = '5110485a5854535a5a39313132303131011921';
const FRAME_52_HEX = '52181f1800343a40464c52585e6400242c343c444c545c643401d0';
const FRAME_53_HEX = '530b03ffff320404ff1908003cec';
const FRAME_54_HEX = '54060b2301ff280ab6';
const FRAME_50_HEX = '501343525232303933363234453031303032322e337f';
const FULL_STREAM_HEX =
    FRAME_51_HEX + FRAME_52_HEX + FRAME_53_HEX + FRAME_54_HEX + FRAME_50_HEX;
const FULL_STREAM = Buffer.from(FULL_STREAM_HEX, 'hex');

async function connectMockMotor(portPath = '/dev/ttyUSB0') {
    let emitData: ((path: string, data: Buffer) => void) | undefined;
    mockedOpenPort.mockImplementation(
        (_path, _baud, onOpen, _onError, onData) => {
            emitData = onData;
            onOpen();
        },
    );

    const motor = new BafangUartMotor(portPath);
    const connected = await motor.connect();
    expect(connected).toBe(true);
    if (!emitData) {
        throw new Error('openPort did not register onData callback');
    }
    return { motor, emitData };
}

describe('BafangUartMotor UART framing, checksums, and writes', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.useRealTimers();
    });

    it('parses both standard and BBS02 variant checksum frames', async () => {
        const { motor, emitData } = await connectMockMotor();
        let dataEvents = 0;
        motor.emitter.on('data', () => {
            dataEvents += 1;
        });

        emitData('/dev/ttyUSB0', FULL_STREAM);

        expect(dataEvents).toBe(5);
        expect(motor.getInfo()).toEqual({
            serial_number: '',
            model: 'SZZ9',
            manufacturer: 'HZXT',
            system_code: '',
            firmware_version: 'CRR2093624E010022.3',
            hardware_version: '1.1',
            voltage: 36,
            max_current: 25,
        });
        expect(motor.getBasicParameters()).toMatchObject({
            low_battery_protection: 31,
            current_limit: 24,
            wheel_diameter: 26,
            magnets_per_wheel_rotation: 1,
            speedmeter_type: SpeedmeterType.External,
        });
        expect(motor.getPedalParameters()).toEqual({
            pedal_type: PedalType.DoubleSignal24,
            pedal_assist_level: AssistLevel.ByDisplay,
            pedal_speed_limit: 255,
            pedal_start_current: 50,
            pedal_slow_start_mode: 4,
            pedal_signals_before_start: 4,
            pedal_time_to_stop: 250,
            pedal_current_decay: 8,
            pedal_stop_decay: 0,
            pedal_keep_current: 60,
        });
        expect(motor.getThrottleParameters()).toEqual({
            throttle_start_voltage: 1.1,
            throttle_end_voltage: 3.5,
            throttle_mode: ThrottleMode.Current,
            throttle_assist_level: AssistLevel.ByDisplay,
            throttle_speed_limit: 40,
            throttle_start_current: 10,
        });
    });

    it.each([1, 2, 3, 5, 7, 19])(
        'parses all frames reliably when delivered in %i-byte chunks',
        async (chunkSize) => {
            const { motor, emitData } = await connectMockMotor();
            let dataEvents = 0;
            motor.emitter.on('data', () => {
                dataEvents += 1;
            });

            // Include a leading garbage byte to verify recovery without wedging
            const stream = Buffer.from(`fe${FULL_STREAM_HEX}`, 'hex');
            for (let i = 0; i < stream.length; i += chunkSize) {
                emitData('/dev/ttyUSB0', stream.subarray(i, i + chunkSize));
            }

            expect(dataEvents).toBe(5);
            expect(motor.getInfo().firmware_version).toBe(
                'CRR2093624E010022.3',
            );
            expect(motor.getBasicParameters().wheel_diameter).toBe(26);
        },
    );

    it('parses short-format write ACKs even when split across chunks', async () => {
        const { motor, emitData } = await connectMockMotor();
        const successes: string[] = [];
        const errors: string[] = [];
        motor.emitter.on('write-success', (code: string) =>
            successes.push(code),
        );
        motor.emitter.on('write-error', (param: string) => errors.push(param));

        // 0x52 ACK (52 18 6a), 0x53 ACK (53 0b 5e), 0x54 ACK (54 06 5a), and an error on 0x54 param 0 (54 00 54)
        const ackStream = Buffer.from('52186a530b5e54065a540054', 'hex');
        for (let i = 0; i < ackStream.length; i += 2) {
            emitData('/dev/ttyUSB0', ackStream.subarray(i, i + 2));
        }

        expect(successes).toEqual(['basic', 'pedal', 'throttle']);
        expect(errors).toEqual(['throttle_start_voltage']);
    });

    it('validates motor info with empty serial number while rejecting invalid non-empty serials', () => {
        const baseInfo = {
            serial_number: '',
            model: 'SZZ9',
            manufacturer: 'HZXT',
            system_code: '',
            firmware_version: 'CRR2093624E010022.3',
            hardware_version: '1.1',
            voltage: 36,
            max_current: 25,
        };

        expect(checkInfo(baseInfo)).toBe(true);
        expect(checkInfo({ ...baseInfo, serial_number: 'AB' })).toBe(false);
        expect(checkInfo({ ...baseInfo, serial_number: 'ABC' })).toBe(true);
        expect(checkInfo({ ...baseInfo, serial_number: 'x'.repeat(61) })).toBe(
            false,
        );
    });

    it('skips serial write when empty, preserves pedal workMode, and uses standard write checksums', async () => {
        jest.useFakeTimers();
        const { motor, emitData } = await connectMockMotor();
        emitData('/dev/ttyUSB0', FULL_STREAM);

        const ok = motor.saveData();
        expect(ok).toBe(true);
        jest.runAllTimers();

        expect(mockedWriteToPort).toHaveBeenCalledTimes(3);
        const sentPackets = mockedWriteToPort.mock.calls.map(([, buf]) =>
            Array.from(buf),
        );

        // Expect 0x16 0x52, 0x16 0x53, 0x16 0x54 (no 0x17 0x01 when serial is empty)
        expect(sentPackets[0].slice(0, 2)).toEqual([0x16, 0x52]);
        expect(sentPackets[1].slice(0, 2)).toEqual([0x16, 0x53]);
        expect(sentPackets[2].slice(0, 2)).toEqual([0x16, 0x54]);

        // Preserve workMode byte (0xff from FRAME_53_HEX) at data[6] -> packet index 9
        expect(sentPackets[1][9]).toBe(0xff);

        // Verify standard write checksums: sum(cmd, len, ...data) & 0xff
        expect(sentPackets[0][sentPackets[0].length - 1]).toBe(0xe6);
        expect(sentPackets[1][sentPackets[1].length - 1]).toBe(0xf5);
        expect(sentPackets[2][sentPackets[2].length - 1]).toBe(0xba);
    });

    it('includes serial write packet when serial_number is present', async () => {
        jest.useFakeTimers();
        const { motor, emitData } = await connectMockMotor();
        emitData('/dev/ttyUSB0', FULL_STREAM);
        motor.setSerialNumber('201608080001');

        expect(motor.saveData()).toBe(true);
        jest.runAllTimers();

        expect(mockedWriteToPort).toHaveBeenCalledTimes(4);
        const firstPacket = Array.from(mockedWriteToPort.mock.calls[0][1]);
        expect(firstPacket.slice(0, 2)).toEqual([0x17, 0x01]);
    });
});
