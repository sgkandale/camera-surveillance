package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"

	ort "github.com/yalue/onnxruntime_go"
)

type ObjectDetector struct {
	Session      *ort.AdvancedSession
	InputTensor  *ort.Tensor[float32]
	OutputTensor *ort.Tensor[float32]
	Mutex        sync.Mutex
}

var globalDetector *ObjectDetector

func findFile(candidates []string) (string, error) {
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			abs, err := filepath.Abs(c)
			if err == nil {
				return abs, nil
			}
			return c, nil
		}
	}
	return "", fmt.Errorf("file not found in candidates: %v", candidates)
}

func InitDetector() error {
	libPath, err := findFile([]string{
		"libonnxruntime.so",
		"worker/libonnxruntime.so",
		"./libonnxruntime.so",
		"./worker/libonnxruntime.so",
	})
	if err != nil {
		return fmt.Errorf("failed to locate libonnxruntime.so: %w", err)
	}

	modelPath, err := findFile([]string{
		"yolo11n.onnx",
		"worker/yolo11n.onnx",
		"./yolo11n.onnx",
		"./worker/yolo11n.onnx",
	})
	if err != nil {
		return fmt.Errorf("failed to locate yolo11n.onnx: %w", err)
	}

	ort.SetSharedLibraryPath(libPath)

	err = ort.InitializeEnvironment()
	if err != nil {
		return fmt.Errorf("failed to init ORT environment: %w", err)
	}

	inputShape := ort.NewShape(1, 3, 320, 320)
	inputData := make([]float32, 307200)
	inputTensor, err := ort.NewTensor(inputShape, inputData)
	if err != nil {
		ort.DestroyEnvironment()
		return fmt.Errorf("failed to create pre-allocated input tensor: %w", err)
	}

	outputShape := ort.NewShape(1, 84, 2100)
	outputData := make([]float32, 176400)
	outputTensor, err := ort.NewTensor(outputShape, outputData)
	if err != nil {
		inputTensor.Destroy()
		ort.DestroyEnvironment()
		return fmt.Errorf("failed to create pre-allocated output tensor: %w", err)
	}

	session, err := ort.NewAdvancedSession(modelPath,
		[]string{"images"},
		[]string{"output0"},
		[]ort.Value{inputTensor},
		[]ort.Value{outputTensor},
		nil,
	)
	if err != nil {
		inputTensor.Destroy()
		outputTensor.Destroy()
		ort.DestroyEnvironment()
		return fmt.Errorf("failed to create ORT session: %w", err)
	}

	globalDetector = &ObjectDetector{
		Session:      session,
		InputTensor:  inputTensor,
		OutputTensor: outputTensor,
	}
	return nil
}

func CleanupDetector() {
	if globalDetector != nil {
		if globalDetector.Session != nil {
			globalDetector.Session.Destroy()
		}
		if globalDetector.InputTensor != nil {
			globalDetector.InputTensor.Destroy()
		}
		if globalDetector.OutputTensor != nil {
			globalDetector.OutputTensor.Destroy()
		}
		ort.DestroyEnvironment()
	}
}

func (d *ObjectDetector) DetectPerson(rgbData []byte) (bool, error) {
	d.Mutex.Lock()
	defer d.Mutex.Unlock()

	inputSlice := d.InputTensor.GetData()
	for i := 0; i < 320*320; i++ {
		r := float32(rgbData[i*3]) / 255.0
		g := float32(rgbData[i*3+1]) / 255.0
		b := float32(rgbData[i*3+2]) / 255.0

		inputSlice[i] = r
		inputSlice[102400+i] = g
		inputSlice[204800+i] = b
	}

	err := d.Session.Run()
	if err != nil {
		return false, fmt.Errorf("failed to run inference: %w", err)
	}

	outputData := d.OutputTensor.GetData()
	personDetected := false
	for col := 0; col < 2100; col++ {
		confidence := outputData[4*2100+col]
		if confidence > 0.5 {
			personDetected = true
			break
		}
	}

	return personDetected, nil
}
