// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {
    MessagingFee,
    MessagingParams,
    MessagingReceipt,
    Origin
} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import { ILayerZeroReceiver } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroReceiver.sol";

/// @dev Test-only mock of the LayerZero endpoint. Never deploy this.
contract EndpointMock {
    uint32 public immutable eid;
    uint256 public nativeFee;

    mapping(address oapp => address delegate) public delegates;
    mapping(uint32 eid => EndpointMock endpoint) public remotes;
    mapping(address sender => mapping(uint32 dstEid => uint64 nonce)) public outboundNonce;

    bytes public lastOptions;

    constructor(uint32 eid_) {
        eid = eid_;
    }

    function setRemote(EndpointMock remote) external {
        remotes[remote.eid()] = remote;
    }

    function setNativeFee(uint256 fee) external {
        nativeFee = fee;
    }

    function setDelegate(address delegate) external {
        delegates[msg.sender] = delegate;
    }

    function quote(MessagingParams calldata, address) external view returns (MessagingFee memory) {
        return MessagingFee(nativeFee, 0);
    }

    function send(
        MessagingParams calldata params,
        address
    ) external payable returns (MessagingReceipt memory receipt) {
        require(msg.value == nativeFee, "EndpointMock: fee");
        EndpointMock remote = remotes[params.dstEid];
        require(address(remote) != address(0), "EndpointMock: no remote");

        uint64 nonce = ++outboundNonce[msg.sender][params.dstEid];
        bytes32 sender = bytes32(uint256(uint160(msg.sender)));
        bytes32 guid = keccak256(abi.encodePacked(nonce, eid, sender, params.dstEid, params.receiver));
        lastOptions = params.options;

        remote.deliver(Origin(eid, sender, nonce), params.receiver, guid, params.message);
        return MessagingReceipt(guid, nonce, MessagingFee(msg.value, 0));
    }

    function deliver(Origin calldata origin, bytes32 receiver, bytes32 guid, bytes calldata message) external {
        ILayerZeroReceiver(address(uint160(uint256(receiver)))).lzReceive(origin, guid, message, msg.sender, "");
    }
}
