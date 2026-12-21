package protocol

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

const (
	CurrentProtocolVersion              ProtocolVersion = 2
	RPCProtocolVersion                  ProtocolVersion = 2
	ProgressNotificationProtocolVersion ProtocolVersion = 2
)

//go:embed channel.schema.json
var channelSchema []byte

const schemaURL = "https://airtrove.dev/schemas/node-channel.json"

type Direction string

const (
	InstanceToNodeFrames Direction = "InstanceToNode"
	NodeToInstanceFrames Direction = "NodeToInstance"
	CloudToNodeFrames    Direction = "CloudToNode"
	NodeToCloudFrames    Direction = "NodeToCloud"
)

var directions = compileDirections()

func compileDirections() map[Direction]*jsonschema.Schema {
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(channelSchema))
	if err != nil {
		panic(fmt.Errorf("read the channel schema: %w", err))
	}
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource(schemaURL, doc); err != nil {
		panic(fmt.Errorf("load the channel schema: %w", err))
	}
	compiled := map[Direction]*jsonschema.Schema{}
	for _, d := range []Direction{InstanceToNodeFrames, NodeToInstanceFrames, CloudToNodeFrames, NodeToCloudFrames} {
		sch, err := compiler.Compile(schemaURL + "#/$defs/" + string(d))
		if err != nil {
			panic(fmt.Errorf("compile the %s frames: %w", d, err))
		}
		compiled[d] = sch
	}
	return compiled
}

type Frame struct {
	Type   string
	Method string
	RPC    bool
	Raw    []byte
}

func Decode(d Direction, raw []byte) (Frame, error) {
	if err := Validate(d, raw); err != nil {
		return Frame{}, err
	}
	var head struct {
		Type    string `json:"type"`
		JSONRPC string `json:"jsonrpc"`
		Method  string `json:"method"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return Frame{}, fmt.Errorf("decode frame: %w", err)
	}
	return Frame{Type: head.Type, Method: head.Method, RPC: head.JSONRPC != "", Raw: raw}, nil
}

func Validate(d Direction, raw []byte) error {
	instance, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("decode frame: %w", err)
	}
	if err := directions[d].Validate(instance); err != nil {
		return fmt.Errorf("frame breaks the %s schema: %w", d, err)
	}
	return nil
}
